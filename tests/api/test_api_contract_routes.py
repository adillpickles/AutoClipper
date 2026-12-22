"""Guard that the API contract and the FastAPI app serve the same endpoints.

The contract's endpoint list is the table in § 2 of
``docs/architecture/api-contract.md`` (``| `METHOD` | `/api/v1/...` | ... |`` rows). This module
parses that table — it does not hard-code the list — builds the app the way the other API tests
do (`create_app` around a `MockService`), and asserts the two sets of (method, path) agree.
"""

import re
from collections.abc import Iterable
from pathlib import Path
from typing import Any, Final

from fastapi.testclient import TestClient
from pydantic import SecretStr

from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia

_CONTRACT_PATH: Final = (
    Path(__file__).resolve().parents[2] / "docs" / "architecture" / "api-contract.md"
)
_TABLE_ROW: Final = re.compile(r"^\|\s*`([A-Z]+)`\s*\|\s*`([^`]+)`")
_PATH_PARAM: Final = re.compile(r"\{([^}:]+)(?::[^}]+)?\}")
# A templated endpoint mention in prose or an example, e.g. ``GET /exports/{export_id}``.
_TEMPLATED_MENTION: Final = re.compile(r"\b(GET|POST|PUT|DELETE|PATCH)\s+`?(/[A-Za-z0-9_./{}-]+)")
_IMPLICIT_METHODS: Final = frozenset({"HEAD", "OPTIONS"})

# FastAPI's own documentation routes, added by the framework rather than the contract: the
# Swagger UI page, its OAuth2 redirect helper and the OpenAPI schema document itself. The
# contract's § 2 table lists the API endpoints only. HEAD is served automatically for GET
# routes (see `_collect_routes`), so only the GET forms are listed here.
_FRAMEWORK_ROUTES: Final = frozenset(
    {
        ("GET", "/docs"),
        ("GET", "/docs/oauth2-redirect"),
        ("GET", "/openapi.json"),
    }
)

# The Windows launcher's session handoff (§ 9.4): registered only when desktop authentication
# is enabled, outside /api/v1 and excluded from the OpenAPI schema in the code
# (`include_in_schema=False`), so it is an internal route the § 2 table deliberately omits.
# It is documented in the contract's prose instead; a dedicated test below pins exactly that.
_DESKTOP_BOOTSTRAP_ROUTE: Final = ("POST", "/desktop-session")


def _contract_text() -> str:
    return _CONTRACT_PATH.read_text(encoding="utf-8")


def _documented_endpoints(text: str) -> set[tuple[str, str]]:
    """Parse the § 2 endpoint table's rows into (method, path) pairs."""
    try:
        section = text.split("## 2. Endpoints", 1)[1].split("\n## ", 1)[0]
    except IndexError:
        raise AssertionError("api-contract.md has no '## 2. Endpoints' section to parse") from None
    endpoints = {
        (match.group(1), match.group(2))
        for line in section.splitlines()
        if (match := _TABLE_ROW.match(line))
    }
    if not endpoints:
        raise AssertionError("no endpoint rows parsed from the § 2 table of api-contract.md")
    return endpoints


def _collect_routes(routes: Iterable[Any], prefix: str = "") -> set[tuple[str, str]]:
    """Collect the (method, path) pairs served by a route list, recursing into sub-routers.

    Current FastAPI keeps an included router in ``app.routes`` as a wrapper without a path of
    its own; its routes live on the wrapper's ``original_router`` (any prefix passed to
    ``include_router`` is on its ``include_context``). Older versions flatten included routers
    into ``app.routes`` directly, which the leaf case below handles.
    """
    collected: set[tuple[str, str]] = set()
    for route in routes:
        original_router = getattr(route, "original_router", None)
        if original_router is not None:
            include_prefix = str(
                getattr(getattr(route, "include_context", None), "prefix", "") or ""
            )
            collected.update(_collect_routes(original_router.routes, prefix + include_prefix))
            continue
        path = getattr(route, "path", None)
        methods = getattr(route, "methods", None) or ()
        if path and methods:
            for method in methods:
                # A GET route also answers HEAD, and CORS answers OPTIONS preflights; the
                # contract lists the explicit verbs only.
                if method not in _IMPLICIT_METHODS:
                    collected.add((str(method), prefix + str(path)))
            continue
        nested = getattr(route, "routes", None)
        if nested:
            collected.update(_collect_routes(nested, prefix + str(path or "")))
    return collected


def _served_routes(root: Path, *, desktop_token: bool = False) -> set[tuple[str, str]]:
    """Build the app around a dummy service (as the other API tests do) and list its routes."""
    root.mkdir(parents=True, exist_ok=True)
    sample = root / "sample.mp4"
    sample.write_bytes(b"fake")
    service = MockService(
        samples=SampleMedia(sample),
        output_dir=root / "artifacts",
        step_s=0.0,
        synchronous=True,
    )
    if desktop_token:
        app = create_app(service, desktop_session_token=SecretStr("t" * 43))
    else:
        app = create_app(service)
    with TestClient(app, raise_server_exceptions=False):
        return _collect_routes(app.routes)


def _served_api_routes(root: Path) -> set[tuple[str, str]]:
    """The default app's routes without the framework's own documentation routes."""
    return _served_routes(root) - _FRAMEWORK_ROUTES


def _format_routes(routes: Iterable[tuple[str, str]]) -> str:
    return "\n".join(f"  {method} {path}" for method, path in sorted(routes)) or "  (none)"


def _path_params(path: str) -> tuple[str, ...]:
    return tuple(_PATH_PARAM.findall(path))


def _skeleton(path: str) -> str:
    """The path with every ``{param}`` placeholder blanked, keeping the static segments."""
    return _PATH_PARAM.sub("{}", path)


def _index_by_skeleton(
    routes: set[tuple[str, str]],
) -> dict[tuple[str, str], tuple[str, tuple[str, ...]]]:
    """Map (method, skeleton) to the route's path and ordered parameter names."""
    index: dict[tuple[str, str], tuple[str, tuple[str, ...]]] = {}
    for method, path in routes:
        index.setdefault((method, _skeleton(path)), (path, _path_params(path)))
    return index


def test_documented_endpoints_match_the_app(tmp_path: Path) -> None:
    documented = _documented_endpoints(_contract_text())
    served = _served_api_routes(tmp_path)

    assert documented == served, (
        "The § 2 table of docs/architecture/api-contract.md and the FastAPI app disagree "
        "on which endpoints exist.\n"
        f"Documented but not served by the app:\n{_format_routes(documented - served)}\n"
        f"Served by the app but not documented:\n{_format_routes(served - documented)}"
    )


def test_documented_path_parameter_names_match_the_app(tmp_path: Path) -> None:
    documented_routes = _documented_endpoints(_contract_text())
    served_routes = _served_api_routes(tmp_path)
    documented = _index_by_skeleton(documented_routes)
    served = _index_by_skeleton(served_routes)

    # A smaller index than the route set means one side spells the same endpoint shape with
    # two different parameter names; the comparison below could not tell which was meant.
    assert len(documented) == len(documented_routes), (
        "the contract spells one endpoint shape with differing parameter names"
    )
    assert len(served) == len(served_routes), (
        "the app serves one endpoint shape with differing parameter names"
    )

    shared = documented.keys() & served.keys()
    assert shared, "no endpoint is shared between the contract and the app to compare"
    mismatches = [
        f"  {method} {skeleton}: contract {_path_params(documented[(method, skeleton)][0])} "
        f"!= app {_path_params(served[(method, skeleton)][0])}"
        for method, skeleton in sorted(shared)
        if documented[(method, skeleton)][1] != served[(method, skeleton)][1]
    ]
    assert not mismatches, (
        "Path parameter names in the contract differ from the app's for these endpoints:\n"
        + "\n".join(mismatches)
    )


def test_templated_endpoint_mentions_in_the_doc_use_the_apps_parameter_names(
    tmp_path: Path,
) -> None:
    """Every ``METHOD /path/{param}`` mention in the doc must name the app's parameters.

    Later sections write paths relative to ``/api/v1`` (e.g. ``GET /jobs/{job_id}``); that
    prefix is restored before comparing. Mentions without placeholders (concrete example IDs,
    a deliberately wrong method in a 405 example, other services' APIs) are not endpoint
    declarations and are out of scope here; the § 2 table itself is covered above.
    """
    served = _index_by_skeleton(_served_api_routes(tmp_path))
    mismatches: list[str] = []
    for line_number, line in enumerate(_contract_text().splitlines(), start=1):
        for match in _TEMPLATED_MENTION.finditer(line):
            method, path = match.group(1), match.group(2)
            if "{" not in path:
                continue
            normalized = path if path.startswith("/api/v1/") else f"/api/v1{path}"
            key = (method, _skeleton(normalized))
            if key not in served:
                mismatches.append(
                    f"  line {line_number}: {method} {normalized} has no endpoint of this "
                    "shape in the app"
                )
            elif _path_params(normalized) != served[key][1]:
                mismatches.append(
                    f"  line {line_number}: {method} {normalized} uses parameter names "
                    f"{_path_params(normalized)} but the app's are {served[key][1]}"
                )
    assert not mismatches, (
        "Templated endpoint mentions in api-contract.md disagree with the app:\n"
        + "\n".join(mismatches)
    )


def test_desktop_bootstrap_route_only_exists_with_desktop_auth(tmp_path: Path) -> None:
    """`POST /desktop-session` (§ 9.4) is internal: it appears only with a desktop token,
    and the contract documents it in prose rather than in the § 2 table."""
    default = _served_routes(tmp_path / "default")
    with_desktop_auth = _served_routes(tmp_path / "desktop", desktop_token=True)

    assert f"{_DESKTOP_BOOTSTRAP_ROUTE[0]} {_DESKTOP_BOOTSTRAP_ROUTE[1]}" in _contract_text(), (
        "api-contract.md no longer documents POST /desktop-session (§ 9.4)"
    )
    assert with_desktop_auth - default == {_DESKTOP_BOOTSTRAP_ROUTE}, (
        "enabling desktop authentication changes the served routes by more than the "
        f"bootstrap route.\nExtra with desktop auth:\n"
        f"{_format_routes(with_desktop_auth - default)}\nMissing with desktop auth:\n"
        f"{_format_routes(default - with_desktop_auth)}"
    )
