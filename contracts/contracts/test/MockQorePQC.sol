// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Test double for the QoreChain PQC precompiles on Hardhat's local
/// network, which has no ML-DSA-87 verifier. The tests sign with real
/// ML-DSA-87 keys in Node, check each signature with the real library, and
/// only then tell this mock that the (pubkey, signature, message) triple is
/// valid. Everything else is refused, the way the chain refuses it.
/// The same code is placed at both precompile addresses with hardhat_setCode.
contract MockQorePQC {
    mapping(bytes32 => bool) public valid;
    mapping(address => bytes) public keys;
    mapping(address => uint8) public algorithms;

    function setValid(bytes calldata pubkey, bytes calldata signature, bytes calldata message) external {
        valid[keccak256(abi.encode(pubkey, signature, message))] = true;
    }

    function setKey(address account, uint8 algorithmId, bytes calldata pubkey) external {
        keys[account] = pubkey;
        algorithms[account] = algorithmId;
    }

    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool)
    {
        return valid[keccak256(abi.encode(pubkey, signature, message))];
    }

    function pqcKeyStatus(address account) external view returns (bool registered, uint8 algorithmId, bytes memory pubkey) {
        pubkey = keys[account];
        registered = pubkey.length != 0;
        algorithmId = algorithms[account];
    }
}
