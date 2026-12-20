defmodule Pea.Codemode.Deno.ConformanceTest do
  use ExUnit.Case, async: true

  use Pea.Codemode.ConformanceTest, runtime: Pea.Codemode.Deno
end
