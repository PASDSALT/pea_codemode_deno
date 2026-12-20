# Pea.Codemode.Deno

**Pea.Codemode.Deno** is a [Deno](https://deno.com)-backed JavaScript codemode runtime for [Pea](https://github.com/PASDSALT/pea) (Pat's Elixir Agent). It implements `Pea.Codemode.Runtime` using a stock `deno` binary (2.9 or later) running a bundled JavaScript worker with zero Deno permissions granted—requiring no Rust or C toolchain to compile.

When `Pea.Tool.Codemode` is enabled on a Pea session, the model can write a short async JavaScript script to call multiple Pea tools, filter or combine their results in code, and print or return only what matters—keeping bulky intermediate tool output out of the conversation context.

> **Note:** Requires Deno 2.9 or later on `PATH` (or configured via `:deno`). JavaScript scripts themselves run inside a permissionless Deno worker with host globals like `Deno` and `fetch` removed, **but** any Pea tools you expose to scripts (`:shared` or `:exclusive`) still execute inside the session's `Pea.Env` with whatever permissions those tools have. Note also that `:memory_mb` sets V8's old-space limit per isolate, not a hard ceiling on total OS process memory.

## Why this exists

In a standard tool-calling loop, inspecting a dozen files or chaining several tool calls forces multiple model round trips and dumps every raw intermediate result into the context window.

Pea's `Pea.Tool.Codemode` lets a model replace those round trips with one JavaScript snippet that calls `await tools.<name>(...)` (including `Promise.all` for parallel calls) and returns only the distilled result. `Pea.Codemode.Deno` lets you run those scripts on a standard V8 engine through an installed `deno` executable:

- **Zero native compilation.** Pure Elixir plus a single bundled `priv/runtime.js` file—no Cargo, C compiler, or WebAssembly build step.
- **Permissionless Deno worker isolation.** Deno starts with `--no-prompt --no-config --no-lock --no-remote --no-npm` and zero `--allow-*` flags. Scripts run in a dedicated Web Worker whose non-ECMAScript globals (`Deno`, `fetch`, timers, etc.) are stripped before any code runs.
- **Full modern V8 JavaScript support.** Reports `deno <version> (V8 <version>)` and enforces per-request timeouts (`timeout_ms`) from the main thread by terminating the worker on deadline.

## How it works

### Architecture

- **`priv/runtime.js`** — Speaks Pea's [codemode runtime protocol v1](https://github.com/PASDSALT/pea/blob/v0.1.0/guides/reference/codemode-runtime-protocol.md) on the main thread (owning stdin, stdout, and request timeouts) while executing the codemode prelude and model script inside a Web Worker that inherits empty Deno permissions and deletes globals outside ECMAScript and ECMA-402.
- **`Pea.Codemode.Deno`** — Elixir module implementing `Pea.Codemode.Runtime` (`Pea.Codemode.Deno.command/1`), resolving the `deno` executable and passing V8's heap flag for `Pea.Codemode.Client` and `Pea.Tool.Codemode`.

### Scripts vs. the tools they invoke

Keep the two execution boundaries distinct:

- **Inside the script (Deno worker):** JavaScript code runs with zero Deno permission grants and with runtime globals like `Deno` and `fetch` removed—it cannot access the host filesystem, network, subprocesses, or environment variables directly. Its only bridge to the outside world is `tools.*`.
- **Inside tool calls (Pea session's `Pea.Env`):** Whenever a script calls `await tools.read(...)` or another exposed tool, `Pea.Tool.Codemode` runs that tool on the Elixir side inside the session's `Pea.Env` (`Pea.Env.Local` on the host by default, or an isolated env driver). Expose only the tools you intend scripts to call (via `codemode: :on` / `:shared` or `codemode: :only` / `:exclusive`), and pair with an isolated `Pea.Env` when running untrusted work.

### Options and limits

Pass runtime options as `{Pea.Codemode.Deno, opts}` (or set `:memory_mb` and `:timeout_ms` on `:codemode` in `Pea.start_session/1`):

- `:deno` — explicit path to the `deno` executable (validated to exist and be executable; defaults to finding `deno` on `PATH`).
- `:memory_mb` — V8 old-space limit in MiB **per isolate** (`--v8-flags=--max-old-space-size=<memory_mb>`), defaulting to `64`. Because Deno runs both a main thread and a worker alongside V8 and runtime overhead, total OS process memory can exceed `:memory_mb`.
- **Limit behavior:** Requests past `timeout_ms` terminate the worker and emit a `"timeout"` trap; deep recursion throws a catchable `RangeError`; exhausting V8 old space can terminate the Deno process without a JSON response; closing stdin stops any in-flight request and exits the Deno process.

### Layout

```text
priv/runtime.js   Codemode runtime: protocol v1 on the main thread, script prelude in a worker
```

## Try it

### Prerequisites

Requires Elixir 1.20 or later, Erlang/OTP 29, and Deno 2.9 or later on `PATH` (verified on Elixir 1.20.4, OTP 29, and Deno 2.9.7 on Linux). Install Deno from [deno.com](https://deno.com); this repository's `mise.toml` also lists Deno for local development.

### Install

Add `:pea` and `:pea_codemode_deno` to your `mix.exs` dependencies:

```elixir
def deps do
  [
    {:pea, github: "PASDSALT/pea", tag: "v0.1.0"},
    {:pea_codemode_deno, github: "PASDSALT/pea_codemode_deno", tag: "v0.1.0"}
  ]
end
```

### Run the standalone offline example (no `llama-server` or API keys needed)

From a checkout of this repository, run [examples/offline.exs](https://github.com/PASDSALT/pea_codemode_deno/blob/v0.1.0/examples/offline.exs). It executes a JavaScript script through `Pea.Tool.Codemode` that calls `Pea.Tool.Read` on itself, prints its line count, and returns a boolean—making no model calls:

```sh
mix deps.get --check-locked
mix run examples/offline.exs
```

### Use in a Pea session

Pass `runtime: Pea.Codemode.Deno` in a session's `:codemode` options and tag the tools scripts may call with `codemode: :on` (available to both the model and scripts) or `codemode: :only` (available to scripts only):

```elixir
{:ok, session} =
  Pea.start_session(
    model: Pea.Model.new(Pea.API.LlamaCpp, "qwen3-8b"),
    root: File.cwd!(),
    tools: [
      {Pea.Tool.Read, codemode: :on},
      {Pea.Tool.Bash, codemode: :only}
    ],
    codemode: [
      runtime: Pea.Codemode.Deno,
      timeout_ms: 5_000,
      memory_mb: 64
    ]
  )
```

To inspect the resolved `deno` executable and flags directly, call `Pea.Codemode.Deno.command/1`:

```elixir
{:ok, {deno, args}} = Pea.Codemode.Deno.command(memory_mb: 64)
# deno: "/usr/local/bin/deno"
# args: ["run", "--no-prompt", ..., "--v8-flags=--max-old-space-size=64", ".../priv/runtime.js"]
```

See Pea's [How to batch tool calls with codemode](https://github.com/PASDSALT/pea/blob/v0.1.0/guides/howtos/how-to-batch-tool-calls-with-codemode.md) guide for full session usage and structured tool outputs.

### Run the test suite and checks

From a checkout of this repository:

```sh
mix test
mix check
```

- `mix test` runs 52 offline tests covering `Pea.Codemode.ConformanceTest` (protocol v1 compliance) and Deno-specific runtime, sandbox, and error-handling behavior. Three tests deliberately exhaust the V8 heap in child processes—expect `Fatal JavaScript out of memory` diagnostics in output during a passing run.
- `mix check` runs formatting (`format --check-formatted`), strict compilation (`compile --warnings-as-errors`), `credo --strict`, ExDoc (`docs --warnings-as-errors`), `mix test`, and Dialyzer.

To format, lint, and type-check `priv/runtime.js` directly with Deno:

```sh
deno fmt --check priv/runtime.js
deno lint priv/runtime.js
deno check priv/runtime.js
```

## License and dependencies

The [MIT License](https://github.com/PASDSALT/pea_codemode_deno/blob/v0.1.0/LICENSE) covers this repository's original Elixir and JavaScript code, tests, examples, and documentation.

Mix fetches dependencies separately, each under its own license:

- **Runtime:** [pea](https://github.com/PASDSALT/pea) (MIT, pinned at `v0.1.0`), along with Pea's Hex dependencies. (Deno is installed separately on the host.)
- **Development and test:** [credo](https://hex.pm/packages/credo) (MIT), [dialyxir](https://hex.pm/packages/dialyxir) (Apache 2.0), and [ex_doc](https://hex.pm/packages/ex_doc) (Apache 2.0).
