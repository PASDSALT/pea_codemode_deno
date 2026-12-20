// A codemode runtime in JavaScript: codemode runtime protocol v1 on stock deno.
//
//   deno run --no-prompt --no-config --no-lock --no-remote --no-npm \
//     --v8-flags=--max-old-space-size=<memory_mb> runtime.js
//
// No --allow-* flags. The main thread owns stdin, stdout and the deadline. The
// prelude runs in a Worker, which inherits the main thread's empty permissions.
//
//   {"init": {"prelude": "<js source>", "timeout_ms": 1000, "memory_mb": 64}}
//   {"call": {"method": "start", "arg": <json>}}
//
// Each request gets one line back:
//
//   {"ok": <json>}          init: {"protocol": 1, "engine": "..."}
//                           call: flush()'s string, parsed as JSON
//   {"error": "<text>"}     the method threw; the worker is still usable
//   {"trap": "<text>"}      the worker is dead; the runtime exits with status 1.
//                           "timeout" or "prelude failed: ..."
//
// memory_mb in init is not enforced here: --max-old-space-size on the command
// line is. Past it, V8 aborts the process without a response.
// When stdin closes the runtime exits with status 0, mid-request too.

const PROTOCOL = 1;
const MIN_DENO = [2, 9];

// The worker's source. It runs as a module from a blob URL.
function worker() {
  // Kept before the globals go.
  const post = globalThis.postMessage.bind(globalThis);
  const later = globalThis.setTimeout;
  const indirectEval = globalThis.eval;
  const ErrorCtor = Error;
  const errorToString = Error.prototype.toString;
  const ownFile = import.meta.url;

  // Every global outside ECMAScript and ECMA-402 is deleted.
  const keep = new Set([
    "globalThis",
    "Infinity",
    "NaN",
    "undefined",
    "eval",
    "isFinite",
    "isNaN",
    "parseFloat",
    "parseInt",
    "decodeURI",
    "decodeURIComponent",
    "encodeURI",
    "encodeURIComponent",
    "escape",
    "unescape",
    "AggregateError",
    "Array",
    "ArrayBuffer",
    "AsyncDisposableStack",
    "Atomics",
    "BigInt",
    "BigInt64Array",
    "BigUint64Array",
    "Boolean",
    "DataView",
    "Date",
    "DisposableStack",
    "Error",
    "EvalError",
    "FinalizationRegistry",
    "Float16Array",
    "Float32Array",
    "Float64Array",
    "Function",
    "Int8Array",
    "Int16Array",
    "Int32Array",
    "Intl",
    "Iterator",
    "JSON",
    "Map",
    "Math",
    "Number",
    "Object",
    "Promise",
    "Proxy",
    "RangeError",
    "ReferenceError",
    "Reflect",
    "RegExp",
    "Set",
    "SharedArrayBuffer",
    "String",
    "SuppressedError",
    "Symbol",
    "SyntaxError",
    "Temporal",
    "TypeError",
    "URIError",
    "Uint8Array",
    "Uint8ClampedArray",
    "Uint16Array",
    "Uint32Array",
    "WeakMap",
    "WeakRef",
    "WeakSet",
  ]);

  let prelude = null;

  // Stacks in V8's own format, without this worker's frames or deno's (ext:...).
  // deno's format names eval'd code `prelude.js, <anonymous>`.
  Error.prepareStackTrace = (error, sites) => {
    let head;
    try {
      head = errorToString.call(error);
    } catch {
      head = "Error";
    }
    const frames = sites.filter((site) => {
      const file = site.getFileName() ?? "";
      return file !== ownFile && !file.startsWith("ext:");
    });
    return [head, ...frames.map((site) => "    at " + site)].join("\n");
  };

  function text(error) {
    try {
      if (
        error !== null && typeof error === "object" &&
        typeof error.stack === "string"
      ) {
        return error.stack;
      }
      return String(error);
    } catch {
      return "an error that can't be shown";
    }
  }

  function load(source) {
    let value;
    try {
      value = indirectEval(source + "\n//# sourceURL=prelude.js");
    } catch (error) {
      return { trap: "prelude failed: " + text(error) };
    }
    if (
      value === null ||
      (typeof value !== "object" && typeof value !== "function")
    ) {
      return {
        trap:
          "prelude failed: TypeError: the prelude must evaluate to an object",
      };
    }
    prelude = value;
    return { ok: null };
  }

  function method(name) {
    const fn = prelude[name];
    if (typeof fn !== "function") {
      throw new TypeError("prelude." + name + " is not a function");
    }
    return fn;
  }

  async function call(name, arg) {
    try {
      method(name).call(prelude, arg);
    } catch (error) {
      return { error: text(error) };
    }
    // One macrotask: the microtask queue is empty by the time it runs.
    await new Promise((resolve) => later(resolve, 0));
    try {
      return { ok: String(method("flush").call(prelude)) };
    } catch (error) {
      return { error: text(error) };
    }
  }

  // A script can dispatch a message event of its own. Those aren't trusted.
  globalThis.addEventListener("message", async ({ data, isTrusted }) => {
    if (!isTrusted) return;
    post(
      data.init !== undefined
        ? load(data.init)
        : await call(data.method, data.arg),
    );
  });
  // A script's unhandled rejection would otherwise kill the worker.
  globalThis.addEventListener(
    "unhandledrejection",
    (event) => event.preventDefault(),
  );

  // deno's queueMicrotask shadows V8's native one, and captures it on first use.
  // Capture it now: deno's message loop needs it after both are deleted.
  globalThis.queueMicrotask(() => {});

  // The prototype chain stays: deno dispatches events through globalThis.dispatchEvent.
  // It holds addEventListener, removeEventListener, dispatchEvent and getParent.
  for (const name of Reflect.ownKeys(globalThis)) {
    if (typeof name !== "string" || keep.has(name)) continue;
    // A delete can uncover a property of the same name underneath: queueMicrotask.
    for (let tries = 0; Object.hasOwn(globalThis, name); tries++) {
      if (tries === 3) throw new ErrorCtor("can't remove the global " + name);
      delete globalThis[name];
    }
  }
}

const encoder = new TextEncoder();

function emit(response) {
  const bytes = encoder.encode(JSON.stringify(response) + "\n");
  for (let n = 0; n < bytes.length;) {
    n += Deno.stdout.writeSync(bytes.subarray(n));
  }
}

function trap(text) {
  emit({ trap: text });
  Deno.exit(1);
}

function engine() {
  return "deno " + Deno.version.deno + " (V8 " + Deno.version.v8 + ")";
}

function denoTooOld() {
  const [major, minor] = Deno.version.deno.split(".").map(Number);
  return major < MIN_DENO[0] || (major === MIN_DENO[0] && minor < MIN_DENO[1]);
}

// flush() returns JSON text: embed it as JSON, or as a string if it isn't valid.
function okValue(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function limit(init, name) {
  const value = init[name];
  if (!Number.isSafeInteger(value) || value < 0) {
    throw `init needs a "${name}" integer`;
  }
  return value;
}

function parseInit(init) {
  if (!isObject(init) || typeof init.prelude !== "string") {
    throw 'init needs a "prelude" string';
  }
  return {
    prelude: init.prelude,
    timeoutMs: limit(init, "timeout_ms"),
    memoryMb: limit(init, "memory_mb"),
  };
}

let runtime = null; // {worker, timeoutMs} after init

// Sends one message to the worker and waits for its reply, or traps at the deadline.
function ask(message) {
  const { worker, timeoutMs } = runtime;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      worker.terminate();
      trap("timeout");
    }, timeoutMs);
    worker.onmessage = ({ data }) => {
      clearTimeout(timer);
      resolve(data);
    };
    worker.postMessage(message);
  });
}

function startWorker(timeoutMs) {
  const source = "(" + worker.toString() + ")()";
  const url = URL.createObjectURL(
    new Blob([source], { type: "text/javascript" }),
  );
  const w = new Worker(url, { type: "module" });
  w.onerror = (event) => {
    event.preventDefault();
    trap("worker failed: " + event.message);
  };
  runtime = { worker: w, timeoutMs };
}

async function init(request) {
  if (runtime) return { error: "init was already sent" };
  if (denoTooOld()) {
    return {
      error: `deno ${
        MIN_DENO.join(".")
      } or later is required, found ${Deno.version.deno}`,
    };
  }
  let init;
  try {
    init = parseInit(request);
  } catch (text) {
    return { error: text };
  }
  startWorker(init.timeoutMs);
  const reply = await ask({ init: init.prelude });
  if (reply.trap) trap(reply.trap);
  return { ok: { protocol: PROTOCOL, engine: engine() } };
}

async function call(request) {
  if (!runtime) return { error: "send init first" };
  if (!isObject(request) || typeof request.method !== "string") {
    return { error: 'call needs a "method" string' };
  }
  // The prelude always receives JSON text. Missing means null.
  const arg = JSON.stringify(request.arg === undefined ? null : request.arg);
  const reply = await ask({ method: request.method, arg });
  if (reply.trap) trap(reply.trap);
  return reply.error !== undefined ? reply : { ok: okValue(reply.ok) };
}

async function handle(line) {
  if (line.trim() === "") return; // tolerate blank lines when typing by hand
  let request;
  try {
    request = JSON.parse(line);
  } catch (error) {
    emit({ error: "invalid request: " + error.message });
    return;
  }
  const hasInit = isObject(request) && "init" in request;
  const hasCall = isObject(request) && "call" in request;
  if (hasInit === hasCall) {
    emit({ error: 'request needs exactly one of "init" or "call"' });
  } else {
    emit(hasInit ? await init(request.init) : await call(request.call));
  }
}

async function* lines(stream) {
  let buffer = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    for (let i; (i = buffer.indexOf("\n")) >= 0;) {
      yield buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
    }
  }
  if (buffer !== "") yield buffer;
}

// Requests run one at a time, in order. Reading goes on meanwhile, so the end
// of stdin ends the process mid-request.
let queue = Promise.resolve();
for await (const line of lines(Deno.stdin.readable)) {
  queue = queue.then(() => handle(line));
}
Deno.exit(0);
