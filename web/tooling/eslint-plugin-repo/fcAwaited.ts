// pattern: Imperative Shell
// repo/fc-awaited: fast-check's `assert`, `sample` and `statistics` are
// called on the namespace import and awaited where they are called. A test
// that drops the promise passes without checking anything, and
// no-floating-promises sees only the bare statement: not `void`, a stored
// promise, or one returned into `expect(() => ...).not.toThrow()`. A named
// import, destructuring, a re-export or an import() is refused, so the call
// site is one this rule reads. An async helper that awaits the run is a
// promise of its own, which this rule does not follow to its caller.
import type { TSESLint, TSESTree } from "@typescript-eslint/utils";

const FC_MESSAGES = {
  namespace:
    "import fast-check as `import * as fc from \"fast-check\"` (or "
    + "`import type`), so that lint can see every assert and sample awaited",
  direct:
    "use the fast-check namespace only as `fc.name`: through an alias, a "
    + "destructuring or a computed name, lint cannot see an assert that is "
    + "not awaited",
  awaited:
    "write `await fc.{{name}}(...)`: a test that does not wait for the "
    + "promise passes without checking anything",
};

const RUNNERS = new Set(["assert", "sample", "statistics"]);
const isFastCheck = (source: TSESTree.Node | null): boolean =>
  source?.type === "TemplateLiteral"
    ? source.quasis.length === 1 && source.quasis[0].value.cooked === "fast-check"
    : source?.type === "Literal" && source.value === "fast-check";

export const fcAwaited: TSESLint.RuleModule<keyof typeof FC_MESSAGES> = {
  meta: {
    type: "problem",
    schema: [],
    messages: FC_MESSAGES,
  },
  create(context) {
    const checkUse = (id: TSESTree.Node): void => {
      const member = id.parent;
      if (member?.type === "TSQualifiedName" || member?.type === "TSTypeQuery") return;
      if (member?.type !== "MemberExpression" || member.object !== id
        || member.computed || member.property.type !== "Identifier") {
        context.report({ node: id, messageId: "direct" });
        return;
      }
      const { name } = member.property;
      if (!RUNNERS.has(name)) return;
      const call = member.parent;
      if (call.type === "CallExpression" && call.callee === member
        && call.parent.type === "AwaitExpression") return;
      context.report({ node: member, messageId: "awaited", data: { name } });
    };
    return {
      ImportDeclaration(node) {
        if (!isFastCheck(node.source) || node.importKind === "type") return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportNamespaceSpecifier") {
            context.report({ node: specifier, messageId: "namespace" });
            continue;
          }
          for (const variable of context.sourceCode.getDeclaredVariables(specifier)) {
            for (const use of variable.references) checkUse(use.identifier);
          }
        }
      },
      "ExportNamedDeclaration, ExportAllDeclaration, ImportExpression"(
        node: TSESTree.ExportNamedDeclaration | TSESTree.ExportAllDeclaration
          | TSESTree.ImportExpression,
      ) {
        if (isFastCheck(node.source)) context.report({ node, messageId: "namespace" });
      },
    };
  },
};
