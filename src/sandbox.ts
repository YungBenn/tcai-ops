import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSHandle,
} from "quickjs-emscripten-core";

export async function runScript(
  script: string,
  functions: Record<string, (call: unknown) => Promise<unknown>>,
): Promise<{ text: string; isError: boolean }> {
  // Each script gets its own WebAssembly instance, which is garbage collected
  // as a whole. So handles need no disposing, and a call that is answered after
  // its script has finished can't touch another script.
  const vm = (await newQuickJSWASMModuleFromVariant(variant)).newContext();
  let finished = false;

  const parse = vm.unwrapResult(vm.evalCode("JSON.parse"));
  for (const [name, call] of Object.entries(functions)) {
    const hostFunction = vm.newFunction(name, (callHandle) => {
      const answer = vm.newPromise();
      call(callHandle && vm.dump(callHandle))
        .then(
          (value) => {
            const json = vm.newString(JSON.stringify(value));
            answer.resolve(
              vm.unwrapResult(vm.callFunction(parse, vm.undefined, json)),
            );
          },
          (error: Error) => answer.reject(vm.newError(error.message)),
        )
        .then(() => {
          if (!finished) vm.runtime.executePendingJobs();
        });
      return answer.handle;
    });
    vm.setProp(vm.global, name, hostFunction);
  }

  const failed = (error: QuickJSHandle) => {
    const thrown = vm.dump(error);
    const text = thrown?.message
      ? `${thrown.name}: ${thrown.message}`
      : JSON.stringify(thrown);
    return { text: text ?? "The script failed", isError: true };
  };

  const started = vm.evalCode(
    `(async () => JSON.stringify(await (async () => {${script}\n})()))()`,
    "script.js",
  );
  if (started.error) return failed(started.error);
  const settled = vm.resolvePromise(started.value);
  vm.runtime.executePendingJobs();
  const result = await settled;
  finished = true;
  if (result.error) return failed(result.error);
  const json = vm.dump(result.value);
  return { text: json ?? "The script returned nothing", isError: false };
}
