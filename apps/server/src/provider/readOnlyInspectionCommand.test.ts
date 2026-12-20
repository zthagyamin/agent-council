import { describe, expect, it } from "@effect/vitest";

import {
  extractAcpCommandLine,
  isReadOnlyInspectionCommand,
} from "./readOnlyInspectionCommand.ts";

describe("isReadOnlyInspectionCommand", () => {
  it.each([
    [
      "Codex skill + folder listing",
      '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command \'Get-Content -Raw C:/Users/dev/.codex/skills/skill-orchestrator/SKILL.md; Get-ChildItem stage1_baseline,stage2_calibration -Name\'',
    ],
    [
      "Codex Test-Path + Get-PSDrive",
      '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command "Get-Content -Raw .codex/skills/skill-orchestrator/SKILL.md; Test-Path -LiteralPath \'D:/Workspace/项目文档/plans/phase-2\'; Get-PSDrive -PSProvider FileSystem"',
    ],
    [
      "Codex Console OutputEncoding + Get-Content + Get-ChildItem",
      '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Content -Encoding utf8 .codex/skills/experimental-design/SKILL.md,.codex/skills/token-efficiency-lite/SKILL.md; Get-ChildItem -LiteralPath \'D:/Workspace/项目文档/plans/phase-2/stage1_baseline\' -Name"',
    ],
    [
      "Codex Select-String pipeline",
      '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command "Get-Content -Raw .codex/skills/skill-orchestrator/SKILL.md,.codex/RTK.md; Select-String -Path .codex/memories/MEMORY.md -Pattern \'stage1|stage2|stage3\' | Select-Object -First 3"',
    ],
    [
      "Codex nested pwsh -NoProfile -Command with shlex mixed quotes",
      '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command \'[Console]::OutputEncoding=[Text.Encoding]::UTF8; pwsh.exe -NoProfile -Command "`$p=\'"\'D:/Workspace/项目文档/plans\'; Test-Path "\'`$p; Get-Content -Raw .codex/skills/token-efficiency-lite/SKILL.md"\'',
    ],
    [
      "Codex shlex-quoted multiline script with $PSVersionTable, if, and rg --files",
      '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command \'$PSVersionTable.PSVersion.ToString()\n$work = \'"\'D:\\\\Workspace\\\\项目文档\\\\archive\'\nTest-Path -LiteralPath "\'$work\nif (Test-Path -LiteralPath $work) { $base = \'"\'run_01_baseline_check\'; rg --files --glob \\"**/"\'$base/predict/protocol.txt" --glob "**/$base/00_summary.md" -- $work }\'',
    ],
    [
      "Antigravity dual Get-ChildItem pipeline",
      "Get-ChildItem -LiteralPath 'D:\\Workspace' -Force | Select-Object Name, FullName; Get-ChildItem -LiteralPath 'D:\\Workspace\\项目文档' -Force | Select-Object Name, FullName",
    ],
    [
      "Antigravity recursive Where-Object filter",
      "Get-ChildItem -LiteralPath 'D:\\Workspace\\项目文档' -Recurse -Directory -Depth 5 | Where-Object { $_.FullName -match 'demo-app|phase-2|run_0[1-3]' } | Select-Object -ExpandProperty FullName",
    ],
    [
      "Antigravity foreach with Join-Path and Where-Object",
      "$base = 'D:\\Workspace\\项目文档\\runs'\nforeach ($d in @('run_01_metrics','run_02_controls')) {\n  Get-ChildItem -LiteralPath (Join-Path $base $d) -Recurse -File -Include *.md,*.py,*.json | Where-Object { $_.FullName -notmatch 'batches|raw|secret|labels' } | Select-Object -ExpandProperty FullName\n}",
    ],
    [
      "Read-only git and rg inspection",
      'git -C C:/repo status --short; git -C C:/repo diff --stat; git -C C:/repo log -n 5 --oneline; rg -n "Remove-Item" C:/repo/src',
    ],
    [
      "stderr suppression to $null and 2>&1 merge",
      "Get-ChildItem -LiteralPath 'D:\\Workspace\\项目文档' 2>$null | Select-Object Name; Get-FileHash README.md 2>&1",
    ],
    [
      "Read-only JSON / Measure-Object / Sort-Object inspection",
      "Get-Content -Raw result.json | ConvertFrom-Json | Select-Object -ExpandProperty metrics | Measure-Object -Line",
    ],
    [
      "Argv array form from Codex",
      [
        "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
        "-NoProfile",
        "-Command",
        "Get-ChildItem -Name | Sort-Object",
      ],
    ],
  ])("allows safe read-only command: %s", (_label, command) => {
    expect(isReadOnlyInspectionCommand(command)).toBe(true);
  });

  it.each([
    ["empty string", ""],
    ["whitespace", "   "],
    ["file write via Set-Content", "Set-Content -Path foo.txt -Value 'x'"],
    ["file append via Add-Content", "Add-Content foo.txt 'x'"],
    ["file write via Out-File", "Get-ChildItem | Out-File listing.txt"],
    ["file write via Tee-Object", "Get-Content a.txt | Tee-Object copy.txt"],
    ["shell output redirect >", "Get-Content a.txt > b.txt"],
    ["shell append redirect >>", "Write-Output hi >> b.txt"],
    ["stderr redirect to file 2>", "Get-ChildItem 2> err.log"],
    ["file deletion via Remove-Item", "Remove-Item -Force foo.txt"],
    ["file deletion alias rm", "rm -rf build"],
    ["file creation via New-Item", "New-Item -ItemType File -Path a.txt"],
    ["file move via Move-Item", "Move-Item a.txt b.txt"],
    ["file copy via Copy-Item", "Copy-Item a.txt b.txt"],
    ["Invoke-Expression dynamic exec", "Invoke-Expression 'Get-ChildItem'"],
    ["iex alias", "iex $cmd"],
    ["Start-Process", "Start-Process notepad.exe"],
    ["call operator &", "& 'python.exe' script.py"],
    ["dot sourcing script", ". ./evil.ps1"],
    ["pwsh -File execution", "pwsh.exe -NoProfile -File script.ps1"],
    ["pwsh -EncodedCommand", "pwsh.exe -EncodedCommand RwBlAHQALQBDAGgAaQBsAGQASQB0AGUAbQA="],
    [
      "nested pwsh hiding write",
      'pwsh.exe -Command "Get-ChildItem; pwsh.exe -Command \'Set-Content x y\'"',
    ],
    ["double-quoted subexpression write", 'Write-Output "$(Remove-Item foo.txt)"'],
    [
      "write hidden inside Where-Object block",
      "Get-ChildItem | Where-Object { Remove-Item $_.FullName; $true }",
    ],
    [
      "write hidden inside foreach body",
      "foreach ($f in Get-ChildItem) { Set-Content $f.FullName 'x' }",
    ],
    [
      "write hidden inside Select-Object calculated property",
      "Get-ChildItem | Select-Object @{N='x';E={Remove-Item $_.FullName}}",
    ],
    ["mutating .NET File write", "[IO.File]::WriteAllText('a.txt', 'hi')"],
    ["mutating .NET File delete", "[System.IO.File]::Delete('a.txt')"],
    ["mutating object method call", "$item = Get-Item a.txt; $item.Delete()"],
    ["ForEach-Object bare method invocation shorthand", "Get-ChildItem | ForEach-Object Delete"],
    ["ForEach-Object -MemberName Delete", "Get-ChildItem | % -MemberName Delete"],
    ["modifying PATH env var", "$env:PATH = 'C:\\evil'"],
    ["network call via Invoke-WebRequest", "Invoke-WebRequest https://example.com"],
    ["network call via curl", "curl https://example.com"],
    ["python arbitrary script", "python -c 'print(1)'"],
    ["node arbitrary script", "node -e 'console.log(1)'"],
    ["git commit", "git commit -m 'msg'"],
    ["git checkout", "git checkout main"],
    ["git -c arbitrary config", "git -c core.fsmonitor=evil status"],
    ["git diff --output file write", "git diff --output=patch.diff"],
    ["git branch delete", "git branch -D feature"],
    ["rg --pre arbitrary exec", "rg --pre evil pattern ."],
    ["find -delete", "find . -name '*.tmp' -delete"],
    ["find -exec", "find . -exec rm {} +"],
    ["unclosed quote", "Get-ChildItem 'unclosed"],
  ])("rejects unsafe or unknown command: %s", (_label, command) => {
    expect(isReadOnlyInspectionCommand(command)).toBe(false);
  });
});

describe("extractAcpCommandLine", () => {
  it("extracts CommandLine, command_line, commandLine, or command from rawInput", () => {
    expect(extractAcpCommandLine({ rawInput: { CommandLine: "Get-ChildItem" } })).toBe(
      "Get-ChildItem",
    );
    expect(extractAcpCommandLine({ rawInput: { command: "rg foo ." } })).toBe("rg foo .");
    expect(extractAcpCommandLine({ rawInput: { commandLine: "git status" } })).toBe("git status");
    expect(extractAcpCommandLine({ rawInput: { ServerName: "t3-code" } })).toBeUndefined();
    expect(extractAcpCommandLine({ title: "Ran command" })).toBeUndefined();
  });
});
