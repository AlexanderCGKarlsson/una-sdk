import assert from "node:assert/strict";
import { test } from "node:test";
import {
  UNA_ATTACHMENT_MAX_FILE_BYTES,
  UnaAttachmentError,
  UnaConfigurationError,
  UnaConnectionKit,
  UnaCryptoError,
  UnaCryptoSession,
  UnaMcpClient,
  UnaMcpError,
  generateUnaConnectionKeyPair,
} from "../dist/index.js";

const ENDPOINT = "https://mcp.unafamily.app/";
const TOKEN = "test-token";
const UPLOAD_URL = "https://upload.example.test/api/storage/upload?token=opaque";
const SECRET_TEXT = "Lechon silog recipe card";

test("encryptBytes uses ciphertext||tag with a 12-byte nonce and no AAD", async () => {
  const { session, rawKey } = await pairedSession();
  const plaintext = new TextEncoder().encode(SECRET_TEXT);

  const encrypted = await session.encryptBytes(plaintext);
  assert.equal(encrypted.keyKind, "agentReadableContent");
  assert.equal(encrypted.keyVersion, 1);
  assert.equal(encrypted.ciphertext.byteLength, plaintext.byteLength + 16);
  assert.equal(Buffer.from(encrypted.nonce, "base64").length, 12);

  // Decrypt the way Una's apps do: AES-GCM, tag appended, no associated data.
  const opened = await rawDecrypt(rawKey, encrypted.ciphertext, encrypted.nonce);
  assert.equal(new TextDecoder().decode(opened), SECRET_TEXT);

  const roundTrip = await session.decryptBytes(encrypted);
  assert.equal(new TextDecoder().decode(roundTrip), SECRET_TEXT);

  // Bytes encrypted elsewhere with the household agent key decrypt too.
  const external = await rawEncrypt(rawKey, plaintext);
  const fromExternal = await session.decryptBytes({ keyVersion: 1, ...external });
  assert.equal(new TextDecoder().decode(fromExternal), SECRET_TEXT);
});

test("decryptBytes rejects tampering and unknown key versions without echoing data", async () => {
  const { session } = await pairedSession();
  const encrypted = await session.encryptBytes(new TextEncoder().encode(SECRET_TEXT));
  const tampered = new Uint8Array(encrypted.ciphertext);
  tampered[0] ^= 0xff;

  await assert.rejects(
    session.decryptBytes({ ...encrypted, ciphertext: tampered }),
    (error) =>
      error instanceof UnaCryptoError &&
      error.code === "decrypt_failed" &&
      !error.message.includes(SECRET_TEXT),
  );
  await assert.rejects(
    session.decryptBytes({ ...encrypted, keyVersion: 2 }),
    (error) => error instanceof UnaCryptoError && error.code === "missing_key_version",
  );
  const unloaded = new UnaCryptoSession({
    privateKeyJwk: (await generateUnaConnectionKeyPair()).privateKeyJwk,
  });
  await assert.rejects(
    unloaded.encryptBytes(new Uint8Array(4)),
    (error) => error instanceof UnaCryptoError && error.code === "missing_key_version",
  );
});

test("upload runs prepare -> POST -> finalize with top-level idempotency keys", async () => {
  const server = await fakeServer();
  const kit = await server.kit();
  const bytes = new TextEncoder().encode(`%PDF-1.7 ${SECRET_TEXT}`);

  const receipt = await kit.attachments.upload(
    {
      targetKind: "listItem",
      targetId: "item1",
      bytes,
      displayName: SECRET_TEXT,
      contentTypeGroup: "pdf",
      originalFilename: "lechon-silog.pdf",
      contentTypeIdentifier: "com.adobe.pdf",
    },
    { idempotencyKey: "attach:item1:abc" },
  );
  assert.equal(receipt.id, "attachment1");

  const prepare = server.toolCall("attachments.prepare_upload");
  assert.deepEqual(Object.keys(prepare).sort(), ["arguments", "idempotencyKey", "tool"]);
  assert.equal(prepare.idempotencyKey, "attach:item1:abc:prepare");
  assert.deepEqual(prepare.arguments, {
    targetKind: "listItem",
    targetId: "item1",
    encryptedByteSize: bytes.byteLength + 16,
    contentTypeGroup: "pdf",
  });

  const upload = server.uploads[0];
  assert.equal(upload.authorization, null, "token must not reach the upload URL");
  assert.equal(upload.contentType, "application/octet-stream");
  assert.equal(upload.body.byteLength, prepare.arguments.encryptedByteSize);

  const finalize = server.toolCall("attachments.finalize_upload");
  assert.equal(finalize.idempotencyKey, "attach:item1:abc:finalize");
  assert.deepEqual(Object.keys(finalize.arguments).sort(), [
    "fileNonce",
    "keyKind",
    "keyVersion",
    "metadataCiphertext",
    "metadataNonce",
    "reservationId",
    "storageId",
    "targetId",
    "targetKind",
  ]);
  assert.equal(finalize.arguments.reservationId, "reservation1");
  assert.equal(finalize.arguments.storageId, "storage1");
  assert.equal(finalize.arguments.keyKind, "agentReadableContent");
  assert.equal(finalize.arguments.keyVersion, 1);

  // What Una's apps will see after decrypting with the household agent key.
  const file = await rawDecrypt(server.rawKey, upload.body, finalize.arguments.fileNonce);
  assert.deepEqual(new Uint8Array(file), bytes);
  const metadata = JSON.parse(
    new TextDecoder().decode(
      await rawDecrypt(
        server.rawKey,
        Buffer.from(finalize.arguments.metadataCiphertext, "base64"),
        finalize.arguments.metadataNonce,
      ),
    ),
  );
  assert.deepEqual(metadata, {
    displayName: SECRET_TEXT,
    contentTypeGroup: "pdf",
    originalFilename: "lechon-silog.pdf",
    contentTypeIdentifier: "com.adobe.pdf",
  });

  for (const body of server.rawBodies()) {
    assert.ok(!body.includes(SECRET_TEXT), "plaintext must not leave the runtime");
    assert.ok(!body.includes("lechon-silog.pdf"), "filename must not leave the runtime");
  }
});

test("upload surfaces policy failures with Una's code", async () => {
  const quota = await fakeServer({
    prepare: { ok: false, code: "storage_quota_full", message: "Storage is full." },
  });
  await assert.rejects(
    (await quota.kit()).attachments.upload(pdfUpload(), { idempotencyKey: "k1" }),
    (error) => error instanceof UnaAttachmentError && error.code === "storage_quota_full",
  );
  assert.equal(quota.uploads.length, 0);

  const mismatch = await fakeServer({
    finalize: { ok: false, code: "size_mismatch", message: "Size did not match." },
  });
  await assert.rejects(
    (await mismatch.kit()).attachments.upload(pdfUpload(), { idempotencyKey: "k2" }),
    (error) => error instanceof UnaAttachmentError && error.code === "size_mismatch",
  );

  const badUpload = await fakeServer({ uploadResponse: { notStorage: true } });
  await assert.rejects(
    (await badUpload.kit()).attachments.upload(pdfUpload(), { idempotencyKey: "k3" }),
    (error) =>
      error instanceof UnaAttachmentError && error.code === "invalid_upload_response",
  );
  assert.equal(badUpload.calls.some((call) => call.tool === "attachments.finalize_upload"), false);
});

test("upload validates locally before any network call", async () => {
  const server = await fakeServer();
  const kit = await server.kit();
  const before = server.calls.length;

  await assert.rejects(
    kit.attachments.upload(pdfUpload(), {}),
    (error) => error instanceof UnaConfigurationError && error.message.includes("idempotencyKey"),
  );
  await assert.rejects(
    kit.attachments.upload(pdfUpload(), { idempotencyKey: "x".repeat(152) }),
    (error) => error instanceof UnaConfigurationError && error.message.includes("151"),
  );
  await assert.rejects(
    kit.attachments.upload({ ...pdfUpload(), displayName: " " }, { idempotencyKey: "k" }),
    (error) => error instanceof UnaConfigurationError,
  );
  await assert.rejects(
    kit.attachments.upload(
      { ...pdfUpload(), bytes: new ArrayBuffer(UNA_ATTACHMENT_MAX_FILE_BYTES - 15) },
      { idempotencyKey: "k" },
    ),
    (error) => error instanceof UnaAttachmentError && error.code === "file_too_large",
  );
  assert.equal(server.calls.length, before);
});

test("list decrypts metadata and read downloads through the token-checked route", async () => {
  const server = await fakeServer({ endpoint: "https://mcp.unafamily.app/mcp" });
  const fileBytes = new TextEncoder().encode(`%PDF ${SECRET_TEXT}`);
  await server.addStoredAttachment("attachment9", fileBytes, {
    displayName: SECRET_TEXT,
    contentTypeGroup: "pdf",
  });
  const kit = await server.kit();

  const rows = await kit.attachments.list({ targetKind: "event", targetId: "event1" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].detailStatus, "readable");
  assert.deepEqual(rows[0].metadata, { displayName: SECRET_TEXT, contentTypeGroup: "pdf" });
  assert.equal("metadataCiphertext" in rows[0], false);
  assert.deepEqual(server.toolCall("attachments.list").arguments, {
    targetKind: "event",
    targetId: "event1",
  });

  const file = await kit.attachments.read(rows[0]);
  assert.deepEqual(file.bytes, fileBytes);
  assert.equal(file.metadata.displayName, SECRET_TEXT);
  assert.equal(file.attachment.id, "attachment9");

  const download = server.downloads[0];
  assert.equal(download.url, "https://mcp.unafamily.app/attachments/download?attachmentId=attachment9");
  assert.equal(download.authorization, `Bearer ${TOKEN}`);

  // A raw row from the low-level client works too.
  const [raw] = await kit.raw.attachments.list({ targetKind: "event", targetId: "event1" });
  assert.equal(typeof raw.fileKeyVersion, "number");
  assert.equal(typeof raw.metadataKeyVersion, "number");
  const again = await kit.attachments.read(raw);
  assert.deepEqual(again.bytes, fileBytes);
});

test("list marks rows unavailable when metadata cannot be decrypted", async () => {
  const server = await fakeServer();
  await server.addStoredAttachment("attachment2", new Uint8Array([1, 2, 3]), {
    displayName: "x",
    contentTypeGroup: "image",
  }, { metadataKeyVersion: 7 });
  const rows = await (await server.kit()).attachments.list({
    targetKind: "listItem",
    targetId: "item1",
  });
  assert.equal(rows[0].detailStatus, "unavailable");
  assert.equal(rows[0].metadata, null);
  assert.equal(rows[0].detailErrorCode, "missing_key_version");
});

test("download never sends the token outside Una's download route", async () => {
  let fetched = 0;
  const client = new UnaMcpClient({
    endpoint: ENDPOINT,
    token: TOKEN,
    fetch: async () => {
      fetched += 1;
      throw new Error("should not fetch");
    },
  });
  for (const path of [
    "https://evil.example/attachments/download?attachmentId=1",
    "//evil.example/attachments/download?attachmentId=1",
    "/attachments/download/../../steal?attachmentId=1",
    "/attachments/download?other=1",
    "/mcp",
  ]) {
    await assert.rejects(
      client.attachments.download(path),
      (error) => error instanceof UnaAttachmentError && error.code === "invalid_download_path",
      path,
    );
  }
  assert.equal(fetched, 0);
});

test("download maps Una error envelopes to UnaMcpError", async () => {
  const client = new UnaMcpClient({
    endpoint: ENDPOINT,
    token: TOKEN,
    fetch: async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: { code: "not_found_or_not_allowed", message: "Not found or not allowed." },
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(
    client.attachments.download("/attachments/download?attachmentId=gone"),
    (error) =>
      error instanceof UnaMcpError &&
      error.code === "not_found_or_not_allowed" &&
      error.status === 404,
  );
});

test("uploadCiphertext refuses insecure upload URLs", async () => {
  const client = new UnaMcpClient({
    endpoint: ENDPOINT,
    token: TOKEN,
    fetch: async () => {
      throw new Error("should not fetch");
    },
  });
  await assert.rejects(
    client.attachments.uploadCiphertext("http://upload.example.test/x", new Uint8Array(16)),
    (error) => error instanceof UnaAttachmentError && error.code === "invalid_upload_url",
  );
});

test("callTool names idempotencyKey or requestId placed inside arguments", async () => {
  const client = new UnaMcpClient({
    endpoint: ENDPOINT,
    token: TOKEN,
    fetch: async () => {
      throw new Error("should not fetch");
    },
  });
  await assert.rejects(
    client.callTool("attachments.prepare_upload", {
      targetKind: "event",
      targetId: "event1",
      encryptedByteSize: 32,
      contentTypeGroup: "pdf",
      idempotencyKey: "misplaced",
    }),
    (error) =>
      error instanceof UnaConfigurationError &&
      error.message.includes("idempotencyKey belongs at the top level"),
  );
  await assert.rejects(
    client.callTool("lists.list_items", { listId: "l1", requestId: "r" }),
    (error) => error instanceof UnaConfigurationError && error.message.includes("requestId"),
  );
});

function pdfUpload() {
  return {
    targetKind: "event",
    targetId: "event1",
    bytes: new TextEncoder().encode("%PDF-1.7"),
    displayName: "Schedule",
    contentTypeGroup: "pdf",
  };
}

async function fakeServer(options = {}) {
  const endpoint = options.endpoint ?? ENDPOINT;
  const pair = await generateUnaConnectionKeyPair({ publicKeyId: "una-test" });
  const { wrapped, rawKey } = await wrapContentKey(pair);
  const calls = [];
  const uploads = [];
  const downloads = [];
  const bodies = [];
  const stored = new Map();
  const rows = [];

  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (url.href === UPLOAD_URL) {
      const body = new Uint8Array(init.body);
      bodies.push(Buffer.from(body).toString("latin1"));
      uploads.push({
        authorization: headers.get("authorization"),
        contentType: headers.get("content-type"),
        body,
      });
      return json(options.uploadResponse ?? { storageId: "storage1" });
    }
    if (url.pathname === "/attachments/download") {
      downloads.push({ url: url.href, authorization: headers.get("authorization") });
      const bytes = stored.get(url.searchParams.get("attachmentId"));
      return new Response(bytes, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    assert.equal(url.href, endpoint);
    bodies.push(init.body);
    const request = JSON.parse(init.body);
    calls.push(request);
    switch (request.tool) {
      case "crypto.list_wrapped_keys":
        return json({ ok: true, result: [wrapped] });
      case "attachments.prepare_upload":
        return json({
          ok: true,
          result: options.prepare ?? {
            ok: true,
            uploadUrl: UPLOAD_URL,
            reservationId: "reservation1",
            expiresAt: Date.now() + 600_000,
            maxFileBytes: UNA_ATTACHMENT_MAX_FILE_BYTES,
          },
        });
      case "attachments.finalize_upload":
        return json({
          ok: true,
          result: options.finalize ?? {
            ok: true,
            attachment: {
              id: "attachment1",
              targetKind: request.arguments.targetKind,
              targetId: request.arguments.targetId,
              byteSize: uploads.at(-1).body.byteLength,
              contentTypeGroup: "pdf",
              keyKind: "agentReadableContent",
              createdAt: 1,
            },
          },
        });
      case "attachments.list":
        return json({ ok: true, result: rows });
      default:
        return json({ ok: false, error: { code: "not_found_or_not_allowed", message: "x" } }, 404);
    }
  };

  return {
    rawKey,
    calls,
    uploads,
    downloads,
    rawBodies: () => bodies,
    toolCall: (tool) => calls.find((call) => call.tool === tool),
    async kit() {
      const kit = new UnaConnectionKit({
        endpoint,
        token: TOKEN,
        privateKeyJwk: pair.privateKeyJwk,
        publicKeyId: pair.publicKeyId,
        fetch,
      });
      await kit.loadAgentReadableKeys();
      return kit;
    },
    async addStoredAttachment(id, bytes, metadata, overrides = {}) {
      const file = await rawEncrypt(rawKey, bytes);
      const meta = await rawEncrypt(rawKey, new TextEncoder().encode(JSON.stringify(metadata)));
      stored.set(id, file.ciphertext);
      rows.push({
        id,
        targetKind: "event",
        targetId: "event1",
        byteSize: file.ciphertext.byteLength,
        storageSha256: null,
        contentTypeGroup: metadata.contentTypeGroup,
        keyKind: "agentReadableContent",
        fileNonce: file.nonce,
        fileKeyVersion: 1,
        metadataCiphertext: Buffer.from(meta.ciphertext).toString("base64"),
        metadataNonce: meta.nonce,
        metadataKeyVersion: 1,
        uploadedByAgent: false,
        createdAt: 1,
        downloadPath: `/attachments/download?attachmentId=${id}`,
        ...overrides,
      });
    },
  };
}

async function pairedSession() {
  const pair = await generateUnaConnectionKeyPair();
  const { wrapped, rawKey } = await wrapContentKey(pair);
  const session = new UnaCryptoSession({
    privateKeyJwk: pair.privateKeyJwk,
    publicKeyId: pair.publicKeyId,
  });
  await session.unwrapAgentReadableKey(wrapped);
  return { session, rawKey };
}

async function wrapContentKey(pair) {
  const recipient = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(Buffer.from(pair.publicKey, "base64url")),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: recipient },
    ephemeral.privateKey,
    256,
  );
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const wrappingKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode("UnaDeviceWrap.v1"),
      info: new Uint8Array(),
    },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, wrappingKey, contentKey),
  );
  const ephemeralPublic = new Uint8Array(
    await crypto.subtle.exportKey("raw", ephemeral.publicKey),
  );
  const envelope = Buffer.concat([
    Buffer.from("UDW1"),
    ephemeralPublic,
    nonce,
    sealed,
  ]);
  const rawKey = await crypto.subtle.importKey(
    "raw",
    contentKey,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  return {
    rawKey,
    wrapped: {
      keyKind: "agentReadableContent",
      keyVersion: 1,
      ciphertext: envelope.toString("base64"),
      publicKeyAlgorithm: pair.algorithm,
      publicKeyId: pair.publicKeyId,
    },
  };
}

async function rawEncrypt(key, plaintext) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext),
  );
  return { ciphertext, nonce: Buffer.from(nonce).toString("base64") };
}

async function rawDecrypt(key, ciphertext, nonce) {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(Buffer.from(nonce, "base64")) },
      key,
      ciphertext,
    ),
  );
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
