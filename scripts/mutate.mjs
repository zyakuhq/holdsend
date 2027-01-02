// Makes one small change at a time to a source file and runs tests on each.
// A change every test lets through is a rule no test holds the code to, or a
// change that makes no difference; a person has to say which (decision 0047).
//
//   npm run mutate -- packages/core/src/transitions.ts packages/core/test never-twice
//
// The first argument is the file; the rest are vitest filters. Give the quick,
// close tests: each change costs at least one run of all of them. It works on
// copies in the system's temporary folder and never touches the repository.
// Not part of `npm run check` or CI: a file takes minutes.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [file, ...filters] = process.argv.slice(2);
if (!file || filters.length === 0) {
  console.error("usage: npm run mutate -- <source file> <vitest filter> [more filters]");
  process.exit(2);
}

const SWAPS = {
  "<": ["<=", ">="], "<=": ["<", ">"], ">": [">=", "<="], ">=": [">", "<"],
  "===": ["!=="], "!==": ["==="], "&&": ["||"], "||": ["&&"],
  "+": ["-"], "-": ["+"], "*": ["/"], "/": ["*"], "+=": ["-="],
};

/** Every change: where, what to write there, and its name. */
function changesOf(source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
  const changes = [];
  const change = (node, text, name) => {
    const start = node.getStart(tree);
    const line = tree.getLineAndCharacterOfPosition(start).line + 1;
    changes.push({ start, end: node.getEnd(), text, name, line, was: node.getText(tree).split("\n")[0].slice(0, 100) });
  };
  const visit = (node) => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node)) return;
    if (ts.isThrowStatement(node)) return change(node, ";", "delete throw");
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.getText(tree);
      const joinsText = operator === "+" && /["'`]/.test(node.getText(tree));
      if (!joinsText) for (const other of SWAPS[operator] ?? []) change(node.operatorToken, other, `${operator} to ${other}`);
      if (operator === "??") change(node, `(${node.left.getText(tree)})`, "drop the ?? fallback");
    }
    const condition = ts.isIfStatement(node) ? node.expression : ts.isConditionalExpression(node) ? node.condition : undefined;
    if (condition) for (const value of ["true", "false"]) change(condition, value, `condition to ${value}`);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) change(node, `!!(${node.operand.getText(tree)})`, "drop !");
    if (ts.isExpressionStatement(node) && node.expression.getFirstToken(tree)?.kind !== ts.SyntaxKind.SuperKeyword) change(node, ";", "delete statement");
    if ((ts.isReturnStatement(node) && !node.expression) || ts.isContinueStatement(node)) change(node, ";", "delete jump");
    if (ts.isNumericLiteral(node)) change(node, String(Number(node.text) + 1), "number + 1");
    if (node.kind === ts.SyntaxKind.TrueKeyword) change(node, "false", "true to false");
    if (node.kind === ts.SyntaxKind.FalseKeyword) change(node, "true", "false to true");
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return changes;
}

/** Whether the tests pass in `dir`. A run over a minute is a change that never ends: it counts as caught. */
function passes(dir) {
  return new Promise((resolve) => {
    const args = [join(root, "node_modules/vitest/vitest.mjs"), "run", "--bail=1", "--reporter=dot", "--maxWorkers=1", ...filters];
    const child = spawn(process.execPath, args, { cwd: dir, stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

const SKIP = new Set(["node_modules", ".git", "dist", "site"]);
const source = readFileSync(join(root, file), "utf8");
const changes = changesOf(source);
const survivors = [];
const base = mkdtempSync(join(tmpdir(), "holdsend-mutate-"));
let next = 0;

async function worker(n) {
  const dir = join(base, String(n));
  cpSync(root, dir, { recursive: true, filter: (path) => !relative(root, path).split(sep).some((part) => SKIP.has(part)) });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  if (!(await passes(dir))) throw new Error("the tests fail, or match nothing, before any change was made");
  while (next < changes.length) {
    const one = changes[next++];
    writeFileSync(join(dir, file), source.slice(0, one.start) + one.text + source.slice(one.end));
    if (await passes(dir)) survivors.push(one);
  }
}

try {
  console.log(`${changes.length} changes to ${file}`);
  await Promise.all(Array.from({ length: Math.max(1, availableParallelism() - 1) }, (_, n) => worker(n)));
} finally {
  rmSync(base, { recursive: true, force: true });
}
survivors.sort((a, b) => a.start - b.start);
for (const one of survivors) console.log(`${file}:${one.line}  ${one.name}:  ${one.was}`);
console.log(`${changes.length - survivors.length} caught, ${survivors.length} not`);
