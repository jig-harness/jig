// Scope: the certificate for a name the owner owns, as two files that another
// program gets and renews. How it gets them is not this program's business.
import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:https";
import { FrontError, readPrivate } from "./files.ts";

export interface CertificateFiles {
  /** The certificate with its issuers after it, in PEM. */
  readonly certificateFile: string;
  readonly keyFile: string;
}

function parsed<T>(file: string, what: string, parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new FrontError(`${file} holds no ${what}`);
  }
}

/** Both files, once they are a certificate a browser accepts for this name. */
export function readCertificate(files: CertificateFiles, name: string) {
  const { certificateFile, keyFile } = files;
  let cert: string;
  let key: string;
  try {
    cert = readFileSync(certificateFile, "utf8");
    key = readPrivate(keyFile);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      throw new FrontError(`the certificate is missing: ${error.message}`);
    throw error;
  }
  const leaf = parsed(
    certificateFile,
    "certificate",
    () => new X509Certificate(cert),
  );
  const privateKey = parsed(keyFile, "private key", () =>
    createPrivateKey(key),
  );
  if (!leaf.checkPrivateKey(privateKey))
    throw new FrontError(`${keyFile} is not the key of ${certificateFile}`);
  if (!leaf.checkHost(name))
    throw new FrontError(
      `the certificate in ${certificateFile} is not for ${name}`,
    );
  const now = Temporal.Now.instant().epochMilliseconds;
  if (leaf.validToDate.getTime() <= now)
    throw new FrontError(
      `the certificate in ${certificateFile} expired on ${leaf.validTo}; renew it`,
    );
  if (leaf.validFromDate.getTime() > now)
    throw new FrontError(
      `the certificate in ${certificateFile} is valid only from ${leaf.validFrom}`,
    );
  return { cert, key };
}

/** Takes a renewed certificate for new connections; open ones keep theirs. A
 * file that cannot be used is named once, and the last good one stays. */
export function followCertificate(
  server: Server,
  files: CertificateFiles,
  name: string,
  current: { readonly cert: string; readonly key: string },
  everyMs = 60_000,
): void {
  let used = current;
  let said = "";
  const timer = setInterval(() => {
    try {
      const next = readCertificate(files, name);
      said = "";
      if (next.cert === used.cert && next.key === used.key) return;
      server.setSecureContext(next);
      used = next;
      console.log(JSON.stringify({ renewed: files.certificateFile }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== said) console.error(`jig-front: ${reason}`);
      said = reason;
    }
  }, everyMs);
  timer.unref();
  server.on("close", () => clearInterval(timer));
}
