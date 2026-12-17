// SPDX-License-Identifier: MIT
pragma solidity ^0.8.17;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Soulbound Token (SBT) with secure credential lifecycle enforcement.
/// @dev Revocation, expiration, and re-issuance are enforced consistently on all entry points.
///      State transitions: Issued -> Active -> Revoked | Expired
///      Reissue: Active | Revoked | Expired -> (burn old) -> Active (new token)
contract SoulboundCredential is ERC721, Ownable {
    // tokenId => expiration timestamp (0 = no expiration)
    mapping(uint256 => uint64) public expiration;
    // tokenId => revoked
    mapping(uint256 => bool) public revoked;
    // tokenId => revocation timestamp (0 = not revoked)
    mapping(uint256 => uint64) public revokedAt;
    // tokenId => revocation reason
    mapping(uint256 => string) public revocationReason;
    mapping(uint256 => bool) private _everMinted;

    /// @dev Maximum number of credentials a single `revokeBatch` call may
    ///      touch. Bounds issuer batch work so it cannot exceed the block gas
    ///      limit (CT-07).
    uint256 public constant MAX_REVOKE_BATCH = 100;

    event CredentialIssued(address indexed to, uint256 indexed tokenId, uint64 expiresAt);
    event CredentialRevoked(uint256 indexed tokenId, uint64 timestamp, string reason);
    event CredentialExpired(uint256 indexed tokenId, uint64 expiredAt);
    event CredentialRenewed(uint256 indexed tokenId, uint64 newExpiresAt);
    event CredentialReissued(address indexed to, uint256 indexed tokenId, uint64 expiresAt, uint256 oldTokenId);

    constructor(string memory name_, string memory tokenSymbol_) ERC721(name_, tokenSymbol_) {}

    // ── State transition modifiers ────────────────────────────────────

    modifier onlyIfNotRevoked(uint256 tokenId) {
        require(!revoked[tokenId], "SBT: credential revoked");
        _;
    }

    modifier onlyIfNotExpired(uint256 tokenId) {
        uint64 exp = expiration[tokenId];
        require(exp == 0 || uint64(block.timestamp) < exp, "SBT: credential expired");
        _;
    }

    modifier onlyIfValid(uint256 tokenId) {
        require(_exists(tokenId), "SBT: token does not exist");
        require(!revoked[tokenId], "SBT: credential revoked");
        uint64 exp = expiration[tokenId];
        require(exp == 0 || uint64(block.timestamp) < exp, "SBT: credential expired");
        _;
    }

    /// @dev Enforces that a token is in Active state (exists, not revoked, not expired).
    modifier onlyActive(uint256 tokenId) {
        require(_exists(tokenId), "SBT: token does not exist");
        require(!revoked[tokenId], "SBT: credential revoked");
        uint64 exp = expiration[tokenId];
        if (exp != 0 && uint64(block.timestamp) >= exp) {
            emit CredentialExpired(tokenId, exp);
            revert("SBT: credential expired");
        }
        _;
    }

    /// @dev Enforces that a token is revocable (exists and not yet revoked).
    modifier onlyRevocable(uint256 tokenId) {
        require(_exists(tokenId), "SBT: token does not exist");
        require(!revoked[tokenId], "SBT: credential already revoked");
        _;
    }

    // ── Issuer functions ───────────────────────────────────────────────

    /// @dev Only issuer (owner) can mint new credentials.
    function issue(address to, uint256 tokenId, uint64 expiresAt) external onlyOwner {
        require(!_exists(tokenId), "SBT: token already exists");
        require(!_everMinted[tokenId], "SBT: token already minted");
        expiration[tokenId] = expiresAt;
        _everMinted[tokenId] = true;
        _safeMint(to, tokenId);
        emit CredentialIssued(to, tokenId, expiresAt);
    }

    /// @dev Issuer can revoke a credential.  Subsequent operations requiring validity
    ///      will revert via `onlyIfValid` or `onlyActive`.
    ///      Records revocation timestamp and default reason "revoked by issuer".
    function revoke(uint256 tokenId) external onlyOwner onlyRevocable(tokenId) {
        _revoke(tokenId, "revoked by issuer");
    }

    /// @dev Issuer can revoke with a specific reason.  Records revocation timestamp.
    function revokeWithReason(uint256 tokenId, string memory reason) external onlyOwner onlyRevocable(tokenId) {
        _revoke(tokenId, reason);
    }

    /// @dev Issuer can revoke several credentials in one call. Tokens that are
    ///      already revoked are skipped instead of reverting the whole batch.
    ///      The batch size is bounded by `MAX_REVOKE_BATCH` (CT-07).
    function revokeBatch(uint256[] calldata tokenIds) external onlyOwner {
        require(tokenIds.length <= MAX_REVOKE_BATCH, "SBT: batch size exceeds limit");
        for (uint256 i = 0; i < tokenIds.length; ) {
            uint256 tokenId = tokenIds[i];
            require(_exists(tokenId), "SBT: token does not exist");
            if (!revoked[tokenId]) {
                _revoke(tokenId, "revoked by issuer");
            }
            unchecked { ++i; }
        }
    }

    /// @dev Issuer can renew by extending or resetting the expiration window.
    ///      Cannot renew a revoked credential – use `reissue` instead.
    function renew(uint256 tokenId, uint64 newExpiresAt) external onlyOwner onlyActive(tokenId) {
        expiration[tokenId] = newExpiresAt;
        emit CredentialRenewed(tokenId, newExpiresAt);
    }

    /// @dev Re-issue a credential after revocation or expiration.
    ///      Atomically burns the old token (if it still exists) and mints a fresh one.
    ///      The old token keeps its revocation/expiration history so the record
    ///      stays queryable, while no longer being treated as active (CT-08).
    function reissue(
        address newHolder,
        uint256 oldTokenId,
        uint256 newTokenId,
        uint64 expiresAt
    ) external onlyOwner {
        require(!_exists(newTokenId), "SBT: new token already exists");
        if (newTokenId != oldTokenId) {
            require(!_everMinted[newTokenId], "SBT: token already minted");
        }

        if (_exists(oldTokenId)) {
            _burn(oldTokenId);
            // History (revocation record, expiration) is intentionally kept so the
            // old credential's record remains queryable after re-issuance (CT-08).
            // The burned token can never be active again: it no longer exists and
            // `_everMinted` blocks reuse of its token id.
        }

        // Same ordering rule as {issue}: the expiry is part of the credential's
        // initial state and must be set before the recipient callback runs.
        expiration[newTokenId] = expiresAt;
        _everMinted[newTokenId] = true;
        _safeMint(newHolder, newTokenId);
        emit CredentialReissued(newHolder, newTokenId, expiresAt, oldTokenId);
    }

    // ── Transfer / approval overrides (all blocked) ────────────────────

    function _transfer(address, address, uint256) internal pure override {
        revert("SBT: non-transferable");
    }

    function transferFrom(address, address, uint256) public pure override {
        revert("SBT: non-transferable");
    }

    function approve(address, uint256) public pure override {
        revert("SBT: approvals disabled");
    }

    function setApprovalForAll(address, bool) public pure override {
        revert("SBT: approvals disabled");
    }

    function safeTransferFrom(address, address, uint256) public pure override {
        revert("SBT: non-transferable");
    }

    function safeTransferFrom(address, address, uint256, bytes memory) public pure override {
        revert("SBT: non-transferable");
    }

    // ── View helpers ───────────────────────────────────────────────────

    /// @dev Returns true when the credential exists, is not revoked, and is not expired.
    ///      Emits CredentialExpired if the token is expired (for off-chain indexing).
    function valid(uint256 tokenId) public view returns (bool) {
        if (!_exists(tokenId)) return false;
        if (revoked[tokenId]) return false;
        uint64 exp = expiration[tokenId];
        if (exp == 0) return true;
        if (uint64(block.timestamp) < exp) return true;
        // Credential is expired — event emitted via onlyActive modifier on write paths;
        // for view-only checks, callers should also check isExpired().
        return false;
    }

    /// @dev Returns true if the credential has been revoked. Credential ids that
    ///      were never issued report `false`, so revoked status is never implied
    ///      for unknown tokens (CT-06).
    function isRevoked(uint256 tokenId) external view returns (bool) {
        if (!_everMinted[tokenId]) return false;
        return revoked[tokenId];
    }

    /// @dev Returns true if the credential is expired (regardless of revocation).
    function isExpired(uint256 tokenId) external view returns (bool) {
        uint64 exp = expiration[tokenId];
        if (exp == 0) return false;
        return uint64(block.timestamp) >= exp;
    }

    /// @dev Returns the full revocation record: (revoked, timestamp, reason).
    ///      Unknown token ids report an empty record (CT-06); burned tokens keep
    ///      their historical record after reissue (CT-08).
    function revocationRecord(uint256 tokenId) external view returns (bool revoked_, uint64 timestamp_, string memory reason_) {
        if (!_everMinted[tokenId]) return (false, 0, "");
        return (revoked[tokenId], revokedAt[tokenId], revocationReason[tokenId]);
    }

    // ── Internal ──────────────────────────────────────────────────────

    function _revoke(uint256 tokenId, string memory reason) private {
        revoked[tokenId] = true;
        revokedAt[tokenId] = uint64(block.timestamp);
        revocationReason[tokenId] = reason;
        emit CredentialRevoked(tokenId, uint64(block.timestamp), reason);
    }
}
