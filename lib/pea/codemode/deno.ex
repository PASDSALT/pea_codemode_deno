defmodule Pea.Codemode.Deno do
  @moduledoc """
  Runs codemode scripts in a Deno worker.

  The codemode runtime is `priv/runtime.js`, run by the `deno` executable with
  no permission grants. It speaks codemode runtime protocol v1 and reports its engine
  as `deno <version> (V8 <version>)`. It needs Deno 2.9 or later.

      {:ok, {deno, args}} = Pea.Codemode.Deno.command(memory_mb: 64)
      # deno: "/usr/local/bin/deno"
      # args: ["run", "--no-prompt", ..., "--v8-flags=--max-old-space-size=64", ".../priv/runtime.js"]

  ## Options

    * `:deno` - the path to the `deno` executable. Defaults to `deno` on `PATH`.
    * `:memory_mb` - V8 old-space limit in MiB per isolate. `Pea.Codemode.Client` sets it
      from its own `:memory_mb`. Defaults to `64`. Total process memory can be higher.

  ## Sandbox

  The worker removes globals such as `Deno` and `fetch` before the prelude runs.
  Scripts can call the tools exposed by `Pea.Tool.Codemode`. Those calls run
  in the Pea environment with the permissions of each tool.

  ## Limits

  A request past `timeout_ms` is a `"timeout"` trap.
  Exhausting V8 old space can end the process without a response.
  Deep recursion throws a catchable `RangeError`.
  Closing stdin stops a running request, and the process exits with status 0.
  """

  @behaviour Pea.Codemode.Runtime

  @default_memory_mb 64

  @flags ~w(run --no-prompt --no-config --no-lock --no-remote --no-npm)

  @doc "Returns the Deno executable and arguments for the bundled JavaScript runtime."
  @impl true
  @spec command(keyword()) :: {:ok, {Path.t(), [String.t()]}} | {:error, String.t()}
  def command(opts) do
    memory_mb = Keyword.get(opts, :memory_mb, @default_memory_mb)
    runtime = Application.app_dir(:pea_codemode_deno, "priv/runtime.js")
    args = @flags ++ ["--v8-flags=--max-old-space-size=#{memory_mb}", runtime]

    case deno(opts) do
      {:ok, deno} -> {:ok, {deno, args}}
      {:error, _text} = error -> error
    end
  end

  defp deno(opts) do
    case Keyword.fetch(opts, :deno) do
      {:ok, path} ->
        configured_deno(path)

      :error ->
        case System.find_executable("deno") do
          nil -> {:error, "deno not found on PATH. Install it from https://deno.com."}
          path -> {:ok, path}
        end
    end
  end

  defp configured_deno(path) do
    case System.find_executable(Path.expand(path)) do
      nil ->
        if File.exists?(path),
          do: {:error, "deno is not executable at #{path}"},
          else: {:error, "deno not found at #{path}"}

      executable ->
        {:ok, executable}
    end
  end
end
