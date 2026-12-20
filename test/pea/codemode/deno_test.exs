defmodule Pea.Codemode.DenoTest do
  # What Deno does where the protocol lets a codemode runtime choose.
  # Pea.Codemode.Deno.ConformanceTest covers the protocol.
  use ExUnit.Case, async: true

  alias Pea.Codemode.ConformanceTest
  alias Pea.Codemode.Deno

  @moduletag :tmp_dir

  describe "command/1" do
    test "runs priv/runtime.js with no permissions and the heap limit" do
      assert {:ok, {deno, args}} = Deno.command(memory_mb: 32)
      assert File.exists?(deno)
      assert "--v8-flags=--max-old-space-size=32" in args
      assert File.exists?(List.last(args))
      refute Enum.any?(args, &String.starts_with?(&1, "--allow"))
    end

    test "defaults to 64 MB" do
      assert {:ok, {_deno, args}} = Deno.command([])
      assert "--v8-flags=--max-old-space-size=64" in args
    end

    test "takes a deno path" do
      {:ok, {deno, _args}} = Deno.command([])
      assert {:ok, {^deno, _args}} = Deno.command(deno: deno)
    end

    test "rejects a directory and a non-executable file", %{tmp_dir: dir} do
      file = Path.join(dir, "deno")
      File.write!(file, "")
      File.chmod!(file, 0o600)

      for path <- [dir, file] do
        assert Deno.command(deno: path) == {:error, "deno is not executable at #{path}"}
      end
    end

    test "names a deno path that doesn't exist" do
      assert Deno.command(deno: "/nonexistent/deno") ==
               {:error, "deno not found at /nonexistent/deno"}
    end
  end

  describe "the codemode runtime" do
    setup do
      port = ConformanceTest.open(Deno, memory_mb: 32)
      %{port: port, init: ConformanceTest.send_init(port, memory_mb: 32, prelude: prelude())}
    end

    test "reports deno and V8 as its engine", %{init: init} do
      assert %{"ok" => %{"protocol" => 1, "engine" => "deno " <> engine}} = init
      assert engine =~ "(V8 "
    end

    test "throws a catchable RangeError on deep recursion", %{port: port} do
      assert ConformanceTest.send_call(port, "recurse", nil) == %{"ok" => ["RangeError"]}
    end

    test "exits with status 133 and no response out of memory", %{port: port} do
      assert ConformanceTest.send_call(port, "hog", nil) == {:exit, 133}
    end

    test "names the request it can't take", %{port: port} do
      assert ConformanceTest.send_init(port) == %{"error" => "init was already sent"}
    end

    test "names the method that doesn't exist", %{port: port} do
      assert ConformanceTest.send_call(port, "missing", nil) ==
               %{"error" => "TypeError: prelude.missing is not a function"}
    end

    test "keeps only the prelude's frames in a stack", %{port: port} do
      assert %{"error" => "TypeError: no \"x\"\n    at Object.boom (prelude.js:" <> rest} =
               ConformanceTest.send_call(port, "boom", "x")

      refute rest =~ "\n"
    end

    test "leaves the EventTarget methods on the prototype chain", %{port: port} do
      assert ConformanceTest.send_call(port, "inherited", nil) ==
               %{"ok" => [["addEventListener", "removeEventListener", "dispatchEvent"]]}
    end

    test "survives an unhandled rejection", %{port: port} do
      assert ConformanceTest.send_call(port, "reject", nil) == %{"ok" => ["rejected"]}
      assert ConformanceTest.send_call(port, "echo", 2) == %{"ok" => [2]}
    end

    test "exits when stdin closes mid-request", %{port: port} do
      Port.command(port, [JSON.encode!(%{"call" => %{"method" => "spin"}}), ?\n])
      {:os_pid, pid} = Port.info(port, :os_pid)
      Port.close(port)

      assert wait_for_exit(pid, 2_000) == :exited
    end
  end

  describe "requests out of order" do
    test "a call before init is an error naming init" do
      port = ConformanceTest.open(Deno)
      assert ConformanceTest.send_call(port, "echo", 1) == %{"error" => "send init first"}
    end

    test "a prelude that fails to load names the SyntaxError" do
      port = ConformanceTest.open(Deno)

      assert %{"trap" => "prelude failed: SyntaxError" <> _} =
               ConformanceTest.send_init(port, prelude: "(")
    end

    test "a prelude that isn't an object is a trap" do
      port = ConformanceTest.open(Deno)

      assert ConformanceTest.send_init(port, prelude: "1") ==
               %{"trap" => "prelude failed: TypeError: the prelude must evaluate to an object"}
    end
  end

  # The conformance prelude and methods for what only this runtime does.
  defp prelude do
    String.replace(ConformanceTest.prelude(), "  flush()", ~S"""
      inherited() {
        this.out.push(["addEventListener", "removeEventListener", "dispatchEvent"]
          .filter((name) => typeof globalThis[name] === "function"));
      },
      reject() { Promise.reject(new Error("no")); this.out.push("rejected"); },
      flush()
    """)
  end

  # Polls until the OS process is gone. The port is closed, so no exit_status arrives.
  defp wait_for_exit(pid, ms_left) when ms_left <= 0, do: {:running, pid}

  defp wait_for_exit(pid, ms_left) do
    case System.cmd("kill", ["-0", to_string(pid)], stderr_to_stdout: true) do
      {_, 0} ->
        Process.sleep(50)
        wait_for_exit(pid, ms_left - 50)

      _ ->
        :exited
    end
  end
end
