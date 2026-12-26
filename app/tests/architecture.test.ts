import { test, expect } from "bun:test";
import ts from "typescript";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const domain = "background/pikpak";
const read = (name: string) => readFileSync(resolve(root, name), "utf8");

// 只审查运行依赖。接口可以共享，副作用必须留在各自的适配层。
function check(name: string, source: string) {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const inDomain = name.startsWith(domain + "/");
  function dependency(target: string) {
    const safe = ["@/utils/cloud-sites", "@/utils/pikpak", "async-mutex", "zod/mini"];
    if (inDomain && !safe.includes(target) && !/^\.\/[\w-]+\.ts$/.test(target)) {
      violations.push("dependency " + target);
    }
    if (name === "utils/delivery-receipt.ts") violations.push("receipt dependency " + target);
    if (target === "wxt/browser") violations.push("browser adapter");
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) dependency(node.moduleSpecifier.text);
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      dependency(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      if (expression.kind === ts.SyntaxKind.ImportKeyword || expression.getText(file) === "require") {
        violations.push("dynamic dependency");
      }
      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : expression.getText(file);
      if (["fetch", "sendNativeMessage", "connectNative", "sendToFluxDown", "executeScript"].includes(method)) {
        violations.push("external effect " + method);
      }
      if (inDomain && ["restoreFiles", "createFolder", "moveFiles"].includes(method) && name !== domain + "/restore.ts") {
        violations.push("drive mutation " + method);
      }
      if (inDomain && method === "download" && name !== domain + "/delivery.ts") violations.push("delivery");
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return violations;
}

test("领域代码不能直连浏览器，转存、移动和投递各有唯一出口", () => {
  const modules = readdirSync(resolve(root, domain)).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  expect(modules).toContain("delivery.ts");
  for (const name of [...modules.map(f => domain + "/" + f), "background/sniff-response.ts", "utils/delivery-receipt.ts"]) {
    expect(check(name, read(name)), name).toEqual([]);
  }
});

test("检查器能拒绝误接浏览器、动态回引、提前转存和提前发送", () => {
  const violations = check(domain + "/selection.ts", [
    'import { browser } from "wxt/browser"',
    'import("../downloads")',
    'await client.restoreFiles(files)',
    'await deps.download(files)',
    'await fetch(url)',
  ].join(";\n"));
  expect(violations).toContain("browser adapter");
  expect(violations).toContain("dynamic dependency");
  expect(violations).toContain("drive mutation restoreFiles");
  expect(violations).toContain("delivery");
  expect(violations).toContain("external effect fetch");
});
