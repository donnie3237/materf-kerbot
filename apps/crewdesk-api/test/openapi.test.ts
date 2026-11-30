import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { openHarness } from "./harness";

const OpenApiDocument = z.object({
  openapi: z.string(),
  info: z.object({ title: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});

const METHODS = ["get", "post", "put", "patch", "delete"];

describe("openapi.yaml", () => {
  test("documents exactly the routes the server has", async () => {
    const spec = OpenApiDocument.parse(
      Bun.YAML.parse(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8")),
    );
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.title).toBe("crewdesk API");
    const documented = Object.entries(spec.paths)
      .flatMap(([path, item]) =>
        Object.keys(item)
          .filter((key) => METHODS.includes(key))
          .map((method) => `${method.toUpperCase()} ${path}`),
      )
      .sort();
    const h = await openHarness("sqlite");
    const served = h.api.routeList().sort();
    await h.close();
    expect(documented).toEqual(served);
  });
});
