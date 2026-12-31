import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PT_SITE_PACK_SCHEMA_VERSION,
  signPtSitePack,
  verifyPtSitePack,
} from "./sign-pt-site-pack.mjs";

test("signPtSitePack signs with kino-pt-site-pack-v1 domain and verifies cleanly", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "kino-pt-pack-test-"));
  try {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const privPath = path.join(dir, "priv.pem");
    const pubPath = path.join(dir, "pub.pem");
    writeFileSync(privPath, privateKey.export({ format: "pem", type: "pkcs8" }));
    chmodSync(privPath, 0o600);
    writeFileSync(pubPath, publicKey.export({ format: "pem", type: "spki" }));

    const packPath = path.join(dir, "pack.json");
    const sigPath = path.join(dir, "pack.json.sig");
    writeFileSync(
      packPath,
      JSON.stringify({
        schema_version: PT_SITE_PACK_SCHEMA_VERSION,
        version: "2026.12.31.1",
        definitions: [{ id: "demo", schema_version: "ptsite.definition.v2" }],
      }),
    );

    const signed = signPtSitePack({ packPath, sigPath, signingKeyFile: privPath });
    assert.equal(signed.version, "2026.12.31.1");
    assert.equal(signed.count, 1);
    assert.match(signed.keyId, /^[0-9a-f]{16}$/);

    const verified = verifyPtSitePack({ packPath, sigPath, verifyKeyFile: pubPath });
    assert.equal(verified.keyId, signed.keyId);

    // Tampering pack.json must fail verification.
    writeFileSync(
      packPath,
      JSON.stringify({
        schema_version: PT_SITE_PACK_SCHEMA_VERSION,
        version: "2026.12.31.2",
        definitions: [{ id: "demo", schema_version: "ptsite.definition.v2" }],
      }),
    );
    assert.throws(() => verifyPtSitePack({ packPath, sigPath, verifyKeyFile: pubPath }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
