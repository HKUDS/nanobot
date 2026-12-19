from __future__ import annotations

RELEASE_IDENTITY = (
    "https://github.com/HKUDS/nanobot/.github/workflows/release-approve.yml@refs/heads/main"
)
RELEASE_ISSUER = "https://token.actions.githubusercontent.com"


def verify_release_approval(payload: bytes, signature: bytes) -> None:
    if not payload or len(payload) > 64 * 1024 or not signature or len(signature) > 256 * 1024:
        raise ValueError("Release approval is missing or exceeds its size limit")
    try:
        from sigstore.models import Bundle
        from sigstore.verify import Verifier
        from sigstore.verify.policy import AllOf, GitHubWorkflowTrigger, Identity

        policy = AllOf([
            Identity(identity=RELEASE_IDENTITY, issuer=RELEASE_ISSUER),
            GitHubWorkflowTrigger("workflow_dispatch"),
        ])
        bundle = Bundle.from_json(signature)
        Verifier.production().verify_artifact(payload, bundle, policy)
    except Exception as exc:
        raise ValueError("Could not verify the official release approval; the current installation was not changed") from exc
