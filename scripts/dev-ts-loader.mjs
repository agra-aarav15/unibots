import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The dev loader for server code: a relative `.js` import resolves to its `.ts` or `.tsx` sibling,
 * and TypeScript is rewritten in the process. tsx runs every import of every service through its
 * own resolver before Node sees it; that, not the compile, is most of the seconds a restarted
 * service spends before it prints anything.
 *
 * Node's own transform has no JSX, and the email templates are `.tsx`. Those go through the
 * esbuild the web app already installs, compiled as classic JSX against the `htm` the template
 * imports: esbuild's automatic runtime hoists an injected `react/jsx-runtime` import above the
 * file, where a module built by the transform step cannot see the template's own `htm`.
 */
const TYPE_SCRIPT = /\.tsx?$/;
const JSX_FACTORY = "htm";
const require = createRequire(import.meta.url);
let esbuild;

function siblingSource(specifier, parentURL) {
  if (!specifier.startsWith(".") || !specifier.endsWith(".js")) return null;
  if (!parentURL?.startsWith("file:") || parentURL.includes("/node_modules/")) return null;
  const base = path.join(path.dirname(fileURLToPath(parentURL)), specifier.replace(/\.js$/, ""));
  return [".ts", ".tsx"].map((extension) => base + extension).find((file) => existsSync(file)) ?? null;
}

function compile(file, contents) {
  try {
    if (!file.endsWith(".tsx")) return stripTypeScriptTypes(contents, { mode: "transform" });
    esbuild ??= require("esbuild");
    const options = { loader: "tsx", format: "esm", jsx: "transform", jsxFactory: JSX_FACTORY, sourcefile: file };
    return esbuild.transformSync(contents, options).code;
  } catch (error) {
    // A syntax error has to name the file: the parser only ever sees its text.
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
}

registerHooks({
  resolve(specifier, context, next) {
    const source = siblingSource(specifier, context.parentURL);
    if (!source) return next(specifier, context);
    // Built from a path: a URL would resolve `../` against the file name rather than its folder.
    return { url: "file:///" + source.replace(/\\/g, "/"), shortCircuit: true };
  },
  load(url, context, next) {
    if (!TYPE_SCRIPT.test(url)) return next(url, context);
    const file = fileURLToPath(url);
    return { format: "module", source: compile(file, readFileSync(file, "utf8")), shortCircuit: true };
  },
});
