#!/usr/bin/env python3
"""Pull the prompt text this port uses straight out of Hermes Agent's source.

Usage: python3 scripts/sync_upstream.py <path-to-hermes-agent-checkout> [output.json]

Parses the upstream Python files with `ast` (nothing is imported or executed), evaluates
the module-level string constants this port needs, and writes them to
src/hermes/upstream.json. The app prefers these over its built-in copies, so when Nous
Research changes a prompt, the weekly GitHub Action picks it up and republishes the app.
Exits 0 and leaves the JSON unchanged if nothing changed.
"""
import ast
import json
import subprocess
import sys
from pathlib import Path

# (file, constant name in that file, key in upstream.json, optional dict key to pick)
WANTED = [
    ("agent/prompt_builder.py", "DEFAULT_AGENT_IDENTITY", "DEFAULT_AGENT_IDENTITY", None),
    ("agent/prompt_builder.py", "SESSION_SEARCH_GUIDANCE", "SESSION_SEARCH_GUIDANCE", None),
    ("agent/prompt_builder.py", "SKILLS_GUIDANCE", "SKILLS_GUIDANCE", None),
    ("agent/background_review.py", "_MEMORY_REVIEW_PROMPT", "MEMORY_REVIEW_PROMPT", None),
    ("agent/background_review.py", "_SKILL_REVIEW_PROMPT", "SKILL_REVIEW_PROMPT", None),
    ("agent/background_review.py", "_COMBINED_REVIEW_PROMPT", "COMBINED_REVIEW_PROMPT", None),
    ("tools/memory_tool.py", "MEMORY_SCHEMA", "MEMORY_TOOL_DESCRIPTION", "description"),
    ("tools/todo_tool.py", "TODO_SCHEMA", "TODO_TOOL_DESCRIPTION", "description"),
]


class Unsupported(Exception):
    pass


def evaluate(node, env):
    """Evaluate string/dict/list literals, `+` concatenation and references to other constants."""
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.Name):
        if node.id in env:
            return env[node.id]
        raise Unsupported(node.id)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return evaluate(node.left, env) + evaluate(node.right, env)
    if isinstance(node, ast.Dict):
        out = {}
        for k, v in zip(node.keys, node.values):
            if k is None:
                continue
            try:
                out[evaluate(k, env)] = evaluate(v, env)
            except Unsupported:
                pass  # keep the parts we can read; we only need specific keys
        return out
    if isinstance(node, (ast.List, ast.Tuple)):
        return [evaluate(e, env) for e in node.elts]
    raise Unsupported(type(node).__name__)


def module_constants(path: Path) -> dict:
    env: dict = {}
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for stmt in tree.body:
        targets = []
        if isinstance(stmt, ast.Assign):
            targets = [t.id for t in stmt.targets if isinstance(t, ast.Name)]
            value = stmt.value
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
            targets = [stmt.target.id]
            value = stmt.value
        if not targets:
            continue
        try:
            result = evaluate(value, env)
        except (Unsupported, TypeError):
            continue
        for name in targets:
            env[name] = result
    return env


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    upstream = Path(sys.argv[1])
    out_path = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parent.parent / "src/hermes/upstream.json"

    prompts, missing = {}, []
    cache: dict = {}
    for rel, const, key, field in WANTED:
        file = upstream / rel
        if not file.exists():
            missing.append(f"{rel} (file gone)")
            continue
        env = cache.setdefault(rel, module_constants(file))
        value = env.get(const)
        if isinstance(value, dict) and field:
            value = value.get(field)
        if isinstance(value, str) and value.strip():
            prompts[key] = value
        else:
            missing.append(f"{rel}:{const}")

    try:
        commit = subprocess.run(["git", "-C", str(upstream), "rev-parse", "HEAD"],
                                capture_output=True, text=True, check=True).stdout.strip()
    except Exception:
        commit = None

    previous = {}
    if out_path.exists():
        previous = json.loads(out_path.read_text(encoding="utf-8"))
    if previous.get("prompts") == prompts:
        print("Upstream prompts unchanged.")
        return 0

    data = {
        "source": "https://github.com/NousResearch/hermes-agent",
        "license": "MIT, Copyright (c) 2025 Nous Research",
        "commit": commit,
        "prompts": prompts,
        "missing": missing,
    }
    out_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Updated {out_path} ({len(prompts)} prompts" + (f"; missing: {', '.join(missing)}" if missing else "") + ")")
    return 0


if __name__ == "__main__":
    sys.exit(main())
