"""Guard for `copperhead create` — validates project name & idempotency.

Usage (drop-in module for CLI):
    from cli_create_guard import validate_name, guard_existing
"""
from __future__ import annotations
import os
import re

_NAME_RE = re.compile(r"^[a-zA-Z0-9_\-]{1,64}$")

class CreateGuardError(ValueError):
    pass

def validate_name(name: str) -> str:
    """Validate project name. Returns trimmed name or raises."""
    trimmed = (name or "").strip()
    if not trimmed:
        raise CreateGuardError("Project name cannot be empty or whitespace-only.")
    if not _NAME_RE.match(trimmed):
        raise CreateGuardError(f"Invalid project name {name!r}. Use 1-64 chars: letters, digits, '-' or '_'.")
    if os.sep in trimmed or '/' in trimmed:
        raise CreateGuardError("Project name cannot contain path separators.")
    return trimmed

def guard_existing(path: str, force: bool = False) -> None:
    """Abort or prompt if target directory already exists."""
    if os.path.exists(path) and os.listdir(path):
        if not force:
            raise CreateGuardError(
                f"Target directory {path!r} already exists and is not empty. "
                f"Re-running would overwrite the existing scaffold. "
                f"Pass --force to overwrite, or choose a different name."
            )

def post_scaffold_verify(project_dir: str) -> list[str]:
    """Smoke-check scaffolded project; return list of warnings."""
    warnings: list[str] = []
    pkg = os.path.join(project_dir, "package.json")
    if not os.path.isfile(pkg):
        warnings.append("package.json missing after scaffold")
        return warnings
    try:
        import json
        with open(pkg, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not data.get("name"):
            warnings.append("package.json has empty 'name' field")
    except Exception as e:
        warnings.append(f"package.json failed to parse: {e}")
    return warnings
