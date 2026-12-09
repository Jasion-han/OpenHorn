import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { PrepareLibraryQuestionInput } from "shared/types";

declare const Bun: {
  Transpiler: new (options: { loader: "tsx" }) => { transformSync(source: string): string };
};

// Run the component's real submission function with local callback recorders.
// These tests never create a conversation, version or model request.
function compile<T>(source: string, bindings: Record<string, unknown>, result: string): T {
  return new Function(
    "bindings",
    new Bun.Transpiler({ loader: "tsx" }).transformSync(`
      const { ${Object.keys(bindings).join(", ")} } = bindings;
      ${source}
      return ${result};
    `),
  )(bindings) as T;
}

const questionSource = readFileSync(
  new URL("./LibraryQuestionDialog.tsx", import.meta.url),
  "utf8",
);
const questionHandler = questionSource.match(
  /onSubmit=\{(async \(event\) => \{[\s\S]*?)\n {10}\}\}/,
)?.[1];
if (!questionHandler) throw new Error("Library question submit function not found");

function questionHarness(discard: boolean) {
  const payloads: PrepareLibraryQuestionInput[] = [];
  const writes: unknown[] = [];
  const lock = { current: false };
  const busy: boolean[] = [];
  let closed = 0;
  const handler = compile<(event: { preventDefault(): void }) => Promise<void>>(
    `const submit = ${questionHandler}\n};`,
    {
      discard,
      question: "  Generated question  ",
      validModel: true,
      model: JSON.stringify(["qa-channel", "qa-model"]),
      scope: { kind: "personal" },
      lock,
      retry: { current: null },
      crypto,
      source: undefined,
      onReselect: undefined,
      draftKey: "personal",
      writeDraft: (value: unknown) => writes.push(value),
      setBusy: (v: boolean) => busy.push(v),
      onPrepare: async (input: PrepareLibraryQuestionInput) => {
        payloads.push(input);
        return false;
      },
      onClose: () => closed++,
    },
    "submit",
  );
  return {
    submit: () => handler({ preventDefault() {} }),
    payloads,
    writes,
    busy,
    lock,
    get closed() {
      return closed;
    },
  };
}

test("discard confirmation blocks question preparation and leaves its draft untouched", async () => {
  const qa = questionHarness(true);
  await qa.submit();
  expect(qa.payloads).toEqual([]);
  expect(qa.writes).toEqual([]);
  expect(qa.busy).toEqual([]);
  expect(qa.lock.current).toBe(false);
});

test("ordinary question retry retains its request identity and draft", async () => {
  const qa = questionHarness(false);
  await qa.submit();
  await qa.submit();
  expect(qa.payloads).toHaveLength(2);
  expect(qa.payloads[0].question).toBe("Generated question");
  expect(qa.payloads[0].requestId).toBe(qa.payloads[1].requestId);
  expect(qa.writes).toHaveLength(2);
  expect(qa.closed).toBe(0);
  expect(qa.lock.current).toBe(false);
});
