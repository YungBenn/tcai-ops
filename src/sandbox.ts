import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSHandle,
} from "quickjs-emscripten-core";

export const MEMORY_LIMIT_MB = 256;
export const TIME_LIMIT_SECONDS = 60;

// QuickJS's own memory limit misses most of the memory that small objects use,
// so the limit is on the WebAssembly memory itself.
function limitedMemory() {
  const wasmMemory = new WebAssembly.Memory({
    initial: 256, // 16 MB, the size QuickJS is built to start with.
    maximum: MEMORY_LIMIT_MB * 16, // Pages of 64 KB.
  });
  const grow = wasmMemory.grow.bind(wasmMemory);
  let full = false;
  // QuickJS asks again for less when it is refused, so the last answer counts.
  wasmMemory.grow = (pages) => {
    full = true;
    const before = grow(pages);
    full = false;
    return before;
  };
  return { wasmMemory, isFull: () => full };
}

export async function runScript(
  script: string,
  functions: Record<string, (call: unknown) => Promise<unknown>>,
  timeLimitMs = TIME_LIMIT_SECONDS * 1000,
): Promise<{ text: string; isError: boolean }> {
  // Each script gets its own WebAssembly instance, which is garbage collected
  // as a whole. So handles need no disposing, and a call that is answered after
  // its script has finished can't touch another script.
  const { wasmMemory, isFull } = limitedMemory();
  const vm = (
    await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }))
  ).newContext();
  let finished = false;

  // Three parts, because a script can be stuck in three ways: the interrupt
  // handler ends a running loop, runJobs ends an endless chain of awaits, and
  // the timer ends a wait.
  // ponytail: one built-in call, such as indexOf on a huge sparse array, can't
  // be interrupted. Run scripts in a separate process if that ever happens.
  const deadline = performance.now() + timeLimitMs;
  const expired = () => performance.now() >= deadline;
  const stopped = Promise.withResolvers<undefined>();
  vm.runtime.setInterruptHandler(() => isFull() || expired());
  // Without this, endless recursion overflows the host's own stack.
  vm.runtime.setMaxStackSize(250_000);
  const runJobs = () => {
    while (!isFull() && !expired() && vm.runtime.hasPendingJob()) {
      vm.runtime.executePendingJobs(1000);
    }
    // A script that ran out of memory may never settle.
    if (isFull()) stopped.resolve(undefined);
  };

  const parse = vm.unwrapResult(vm.evalCode("JSON.parse"));
  for (const [name, call] of Object.entries(functions)) {
    const hostFunction = vm.newFunction(name, (callHandle) => {
      const answer = vm.newPromise();
      const settle = (use: () => void) => {
        if (finished) return;
        use();
        runJobs();
      };
      call(callHandle && vm.dump(callHandle))
        .then(
          (value) =>
            settle(() => {
              const json = vm.newString(JSON.stringify(value));
              if (isFull()) return;
              const parsed = vm.callFunction(parse, vm.undefined, json);
              if (parsed.error) answer.reject(parsed.error);
              else answer.resolve(parsed.value);
            }),
          (error: Error) =>
            settle(() => answer.reject(vm.newError(error.message))),
        )
        .catch(stopped.reject);
      return answer.handle;
    });
    vm.setProp(vm.global, name, hostFunction);
  }

  const outOfMemory = {
    text: `The script was stopped: it needed more than ${MEMORY_LIMIT_MB} MB of memory. Read or keep less data at once.`,
    isError: true,
  };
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
  runJobs();
  const timer = setTimeout(
    stopped.resolve,
    Math.max(0, deadline - performance.now()),
  );
  const result = await Promise.race([settled, stopped.promise])
    .catch((error) => {
      // QuickJS itself can break when an answer doesn't fit in memory.
      if (!isFull()) throw error;
    })
    .finally(() => {
      finished = true;
      clearTimeout(timer);
    });
  if (isFull()) return outOfMemory;
  if (!result || expired()) {
    return {
      text: `The script was stopped after ${timeLimitMs / 1000} seconds, the time limit including waiting. Read less data or make fewer calls.`,
      isError: true,
    };
  }
  if (result.error) return failed(result.error);
  const json = vm.dump(result.value);
  // Copying the answer out of the sandbox needs memory too.
  if (isFull()) return outOfMemory;
  return { text: json ?? "The script returned nothing", isError: false };
}
