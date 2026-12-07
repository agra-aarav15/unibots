import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const loader = new URL("./dev-ts-loader.mjs", import.meta.url).href;

const MAIN = [
  'import { Greeter } from "./greeter.js";',
  "",
  "export enum Level {",
  "  Quiet = 0,",
  "  Loud = 1,",
  "}",
  "",
  'console.log(new Greeter("dev").greet(Level.Loud));',
  "",
].join("\n");

const GREETER = [
  "export class Greeter {",
  "  constructor(private readonly name: string) {}",
  "  greet(level: number): string {",
  '    return `${level > 0 ? "HELLO" : "hello"} ${this.name}`;',
  "  }",
  "}",
  "",
].join("\n");

const TEMPLATE = [
  'import { Greeter } from "./greeter.js";',
  'import { htm } from "./htm.js";',
  "",
  "const element: any = <p>{new Greeter(\"dev\").greet(1)}</p>;",
  "console.log(element.children[0]);",
  "",
].join("\n");

/** A service laid out like apps/api: a `.js` import that only exists as `.ts`, with TS syntax. */
function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "dev-ts-loader-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "package.json"), '{ "type": "module" }\n');
  writeFileSync(path.join(root, "main.ts"), MAIN);
  writeFileSync(path.join(root, "greeter.ts"), GREETER);
  return root;
}

function run(root) {
  return execFileSync(process.execPath, ["--no-warnings", "--import", loader, path.join(root, "main.ts")], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("loads TypeScript that a relative .js import only names as .ts", (t) => {
  assert.equal(run(fixture(t)), "HELLO dev");
});

test("compiles JSX, because the email templates are .tsx", (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "template.tsx"), TEMPLATE);
  writeFileSync(path.join(root, "htm.ts"), 'export const htm = (type: string, props: unknown, ...children: string[]) => ({ type, children });\n');
  writeFileSync(path.join(root, "main.ts"), 'import "./template.js";\n');
  assert.equal(run(root), "HELLO dev");
});

test("reports the file the service failed on instead of hiding it", (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, "nested"), { recursive: true });
  writeFileSync(path.join(root, "nested", "broken.ts"), "export const broken: number = ;\n");
  writeFileSync(path.join(root, "main.ts"), 'import "./nested/broken.js";\nconsole.log("unreachable");\n');
  assert.throws(
    () => run(root),
    (error) => {
      assert.match(String(error.stderr), /nested[\\/]broken\.ts/);
      return true;
    },
  );
});
