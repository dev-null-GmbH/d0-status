import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  observe,
  render,
  targets,
  validateIncidents,
  type Snapshot,
} from "./status";

const accessDeniedXML = '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>AccessDenied</Code><Message>Access Denied</Message><Resource>/</Resource><RequestId>fixture</RequestId></Error>';

describe("public probes", () => {
  test("a verified HTTPS observation requires hybrid key exchange", async () => {
    const dir = mkdtempSync(join(tmpdir(), "d0-probe-tls-"));
    try {
      const certFile = join(dir, "server.crt");
      const keyFile = join(dir, "server.key");
      const issued = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec",
        "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
        "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
        "-keyout", keyFile, "-out", certFile], { stdout: "ignore", stderr: "ignore" });
      expect(issued.exitCode).toBe(0);
      const cert = readFileSync(certFile);
      const key = readFileSync(keyFile);
      for (const group of ["X25519MLKEM768", "X25519", "P-256"]) {
        let requests = 0;
        const server = Bun.serve({
          hostname: "127.0.0.1", port: 0,
          tls: { cert, key, ecdhCurve: group },
          fetch() { requests++; return new Response(null, { status: 204 }); },
        });
        try {
          const fetcher = ((url, options) => fetch(url, {
            ...options, tls: { ...options?.tls, ca: cert },
          })) as typeof fetch;
          const result = await observe({ ...targets[0], url: server.url.toString() }, fetcher);
          const hybrid = group === "X25519MLKEM768";
          expect(result.result).toBe(hybrid ? "responding" : "check_failed");
          expect(requests).toBe(hybrid ? 1 : 0);
        } finally {
          await server.stop(true);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("only exact endpoint contracts count; redirects and credentials are never used", async () => {
    for (const target of targets) {
      const fetcher = (async (url: string, init: RequestInit) => {
        expect(url).toBe(target.url);
        expect(init.method).toBe("GET");
        expect(init.credentials).toBe("omit");
        expect(init.redirect).toBe("error");
        expect(init.signal).toBeInstanceOf(AbortSignal);
        const headers = new Headers(init.headers);
        expect(headers.get("Authorization")).toBeNull();
        expect(headers.get("Cookie")).toBeNull();
        if (target.expectedStatus === 403) {
          expect(headers.get("Accept")).toBe("application/xml");
          return new Response(accessDeniedXML, {
            status: 403,
            headers: { "content-type": "application/xml; charset=UTF-8" },
          });
        }
        if (target.expectedStatus === 204) return new Response(null, { status: 204 });
        return Response.json(
          "resource" in target
            ? {
                resource: target.resource,
                authorization_servers: ["https://auth.d0.eu"],
              }
            : {
                issuer: "https://auth.d0.eu",
                jwks_uri: "https://auth.d0.eu/oauth2/jwks",
              },
        );
      }) as typeof fetch;
      expect((await observe(target, fetcher)).result).toBe("responding");
    }
  });
  test("a generic 403 or invalid S3 response stays unverified", async () => {
    const target = targets.find((value) => value.id === "s3")!;
    const xml = { "content-type": "application/xml" };
    for (const response of [
      new Response("Forbidden", { status: 403, headers: xml }),
      new Response(accessDeniedXML, { status: 403, headers: { "content-type": "text/html" } }),
      new Response(accessDeniedXML.replace("AccessDenied", "SignatureDoesNotMatch"), { status: 403, headers: xml }),
      new Response(`<html>${accessDeniedXML}</html>`, { status: 403, headers: xml }),
      new Response(accessDeniedXML.replace("</Error>", ""), { status: 403, headers: xml }),
      new Response(accessDeniedXML.replace("Access Denied", "x".repeat(65536)), { status: 403, headers: xml }),
    ]) {
      const observation = await observe(target, (async () => response) as typeof fetch);
      expect(observation.result).toBe("check_failed");
      expect(observation.reason).toBe("invalid_metadata");
    }
    const response = new Response(accessDeniedXML, { status: 503, headers: xml });
    expect((await observe(target, (async () => response) as typeof fetch)).reason).toBe("unexpected_status");
  });
  test("cross-environment metadata, oversized or malformed responses, and failures stay unverified", async () => {
    const target = targets.find((value) => value.id === "accounting-test")!;
    for (const response of [
      Response.json({
        resource: "https://api.d0.eu/accounting",
        authorization_servers: ["https://auth.d0.eu"],
      }),
      Response.json({
        resource: "https://api.test.d0.eu/accounting",
        authorization_servers: ["https://attacker.invalid"],
      }),
      new Response("{}", { headers: { "content-type": "text/html" } }),
      new Response("{", { headers: { "content-type": "application/json" } }),
      Response.json({ data: "a".repeat(65537) }),
      new Response(null, { status: 302 }),
      new Response(null, { status: 503 }),
    ])
      expect(
        (await observe(target, (async () => response) as typeof fetch)).result,
      ).toBe("check_failed");
    expect(
      (
        await observe(target, (async () => {
          throw new Error("private response must not appear");
        }) as typeof fetch)
      ).reason,
    ).toBe("unreachable");
  });
});

test("incident publication validates its scope and renders operator text as text", () => {
  const incidents = [
    {
      id: "fixture",
      title: "<script>probe</script>",
      message: "Synthetic incident & evidence",
      components: ["console"],
      status: "monitoring",
      started_at: "2026-10-15T10:00:00Z",
      updated_at: "2026-10-15T10:01:00Z",
    },
  ];
  const snapshot: Snapshot = {
    schema: "d0.public-status.v1",
    observed_at: "2026-10-15T10:01:00Z",
    expires_at: "2026-10-15T10:16:00Z",
    observations: [],
    incidents: validateIncidents(incidents),
  };
  expect(render(snapshot)).toContain("&lt;script&gt;probe&lt;/script&gt;");
  expect(render(snapshot)).not.toContain("<script>probe</script>");
  for (const invalid of [
    null,
    [...incidents, ...incidents],
    [{ ...incidents[0], components: ["unknown"] }],
    [{ ...incidents[0], status: "operational" }],
    [{ ...incidents[0], updated_at: "2026-10-14T10:01:00Z" }],
    [{ ...incidents[0], privateData: "not public" }],
  ]) {
    expect(() => validateIncidents(invalid)).toThrow();
  }
});
