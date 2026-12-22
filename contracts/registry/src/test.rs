extern crate std;

use account_factory::{AccountFactoryContract, AccountFactoryContractClient};
use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use passkey_account::{AccountSignature, WebAuthnCredential};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    events::Event,
    testutils::{
        storage::Persistent as _, Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke,
    },
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorizationWithAddress, InvokeContractArgs, Limits,
        ScAddress, ScSymbol, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, ToXdr,
        WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, String, TryFromVal, Val, Vec,
};

use crate::{
    events::{
        BatchFrozen, BatchMetadataUpdated, BatchUnfrozen, ContractUpgraded,
        CustodyCheckpointRecorded,
    },
    merkle::{compute_leaf, hash_pair, sha256_bytes, verify_proof, MAX_PROOF_DEPTH},
    storage::DataKey,
    types::{
        BatchStatus, ClaimOutcome, CustodyCheckpoint, RegistryError, UnitStatus, VerifyStatus,
        WarrantyTransferPolicy, DEFAULT_MAX_CLAIMS_PER_UNIT, SECONDS_PER_MONTH,
        TRANSFER_COOLDOWN_SECONDS,
    },
    VeritagRegistry, VeritagRegistryClient,
};

type SampleUnitData = (BytesN<32>, Bytes, BytesN<32>, Vec<BytesN<32>>);

struct TestFixture<'a> {
    env: Env,
    contract_id: Address,
    client: VeritagRegistryClient<'a>,
    admin: Address,
    brand: Address,
    service_center: Address,
    alice: Address,
    bob: Address,
}

impl<'a> TestFixture<'a> {
    fn setup() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_700_000_000;
            li.sequence_number = 100;
        });

        let contract_id = env.register(VeritagRegistry, ());
        let client = VeritagRegistryClient::new(&env, &contract_id);

        let admin = Address::generate(&env);
        let brand = Address::generate(&env);
        let service_center = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        client.init(&admin);

        Self {
            env,
            contract_id,
            client,
            admin,
            brand,
            service_center,
            alice,
            bob,
        }
    }

    fn setup_verified_brand(&self) {
        let domain = String::from_str(&self.env, "acme-hardware.example");
        self.client.register_brand(&self.brand, &domain);
        self.client.verify_brand(&self.brand);
        self.client
            .register_service_center(&self.brand, &self.service_center);
    }

    fn hash_str(&self, s: &str) -> BytesN<32> {
        let bytes = Bytes::from_slice(&self.env, s.as_bytes());
        sha256_bytes(&self.env, &bytes)
    }

    fn activation_commitment(
        &self,
        committer: &Address,
        unit_id: &BytesN<32>,
        secret: &Bytes,
        salt: &Bytes,
    ) -> BytesN<32> {
        let mut payload = committer.clone().to_xdr(&self.env);
        payload.extend_from_array(&unit_id.to_array());
        payload.append(secret);
        payload.append(salt);
        sha256_bytes(&self.env, &payload)
    }

    /// Builds a sorted-pair Merkle tree over `n` synthetic units and returns
    /// `(merkle_root, Vec<(serial_hash, secret_bytes, secret_hash, proof)>)`.
    fn build_sample_batch(&self, count: usize) -> (BytesN<32>, std::vec::Vec<SampleUnitData>) {
        let mut units = std::vec::Vec::with_capacity(count);
        let mut leaves = std::vec::Vec::with_capacity(count);

        for i in 0..count {
            let serial_str = std::format!("SN-{:06}", i + 1);
            let secret_str = std::format!("SECRET-{:06}-KEY", i + 1);

            let serial_hash = self.hash_str(&serial_str);
            let secret_bytes = Bytes::from_slice(&self.env, secret_str.as_bytes());
            let secret_hash = sha256_bytes(&self.env, &secret_bytes);
            let leaf = compute_leaf(&self.env, &serial_hash, &secret_hash);

            units.push((serial_hash, secret_bytes, secret_hash));
            leaves.push(leaf);
        }

        // Build layers bottom-up; duplicate odd trailing node at each level.
        let mut layers: std::vec::Vec<std::vec::Vec<BytesN<32>>> = std::vec![leaves];
        while layers.last().unwrap().len() > 1 {
            let current = layers.last().unwrap();
            let mut next = std::vec::Vec::new();
            let mut idx = 0;
            while idx < current.len() {
                let left = &current[idx];
                let right = if idx + 1 < current.len() {
                    &current[idx + 1]
                } else {
                    &current[idx]
                };
                next.push(hash_pair(&self.env, left, right));
                idx += 2;
            }
            layers.push(next);
        }

        let root = layers.last().unwrap()[0].clone();
        let mut result = std::vec::Vec::with_capacity(count);

        for (unit_idx, (serial_hash, secret_bytes, secret_hash)) in units.into_iter().enumerate() {
            let mut proof = Vec::new(&self.env);
            let mut idx = unit_idx;
            for layer in layers.iter().take(layers.len() - 1) {
                let sibling_idx = if idx % 2 == 0 {
                    if idx + 1 < layer.len() {
                        idx + 1
                    } else {
                        idx
                    }
                } else {
                    idx - 1
                };
                proof.push_back(layer[sibling_idx].clone());
                idx /= 2;
            }
            result.push((serial_hash, secret_bytes, secret_hash, proof));
        }

        (root, result)
    }
}

#[test]
fn test_init_and_admin_controls() {
    let f = TestFixture::setup();

    let cfg = f.client.get_config().unwrap();
    assert_eq!(cfg.admin, f.admin);
    assert_eq!(cfg.max_claims_per_unit, DEFAULT_MAX_CLAIMS_PER_UNIT);

    // Double init fails
    let dup = f.client.try_init(&f.admin);
    assert_eq!(dup, Err(Ok(RegistryError::AlreadyInitialized)));

    // Invalid max claims fails
    assert_eq!(
        f.client.try_set_max_claims_per_unit(&0),
        Err(Ok(RegistryError::InvalidInput))
    );

    f.client.set_max_claims_per_unit(&3);
    assert_eq!(f.client.get_config().unwrap().max_claims_per_unit, 3);

    // Rotate admin
    let new_admin = Address::generate(&f.env);
    f.client.rotate_admin(&new_admin);
    assert_eq!(f.client.get_config().unwrap().admin, new_admin);
}

#[test]
fn test_brand_registration_verification_and_key_rotation() {
    let f = TestFixture::setup();

    // Empty domain rejected
    let empty = String::from_str(&f.env, "");
    assert_eq!(
        f.client.try_register_brand(&f.brand, &empty),
        Err(Ok(RegistryError::InvalidInput))
    );

    let domain = String::from_str(&f.env, "luxury-watch.swiss");
    f.client.register_brand(&f.brand, &domain);

    // Duplicate registration rejected
    assert_eq!(
        f.client.try_register_brand(&f.brand, &domain),
        Err(Ok(RegistryError::BrandAlreadyExists))
    );

    let record = f.client.get_brand(&f.brand).unwrap();
    assert!(!record.verified);
    assert_eq!(record.domain, domain);
    assert_eq!(record.admin, f.brand);

    // Unverified brand cannot commit batches or register service centers
    let batch_id = f.hash_str("BATCH-01");
    let root = f.hash_str("ROOT");
    let meta = f.hash_str("META");
    assert_eq!(
        f.client.try_commit_batch(
            &f.brand,
            &batch_id,
            &root,
            &24,
            &meta,
            &100,
            &None,
            &None,
            &WarrantyTransferPolicy::Full,
        ),
        Err(Ok(RegistryError::BrandNotVerified))
    );
    assert_eq!(
        f.client
            .try_register_service_center(&f.brand, &f.service_center),
        Err(Ok(RegistryError::BrandNotVerified))
    );

    // Verify brand
    f.client.verify_brand(&f.brand);
    assert!(f.client.get_brand(&f.brand).unwrap().verified);

    // Rotate brand admin key and commit batch with new key
    let rotated_signer = Address::generate(&f.env);
    f.client.rotate_brand_admin(&f.brand, &rotated_signer);
    assert_eq!(f.client.get_brand(&f.brand).unwrap().admin, rotated_signer);

    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &24,
        &meta,
        &100,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert!(f.client.get_batch(&f.brand, &batch_id).is_some());
}

#[test]
fn test_brand_verification_revocation_and_domain_update() {
    use crate::events::{BrandDomainUpdated, BrandVerificationRevoked};

    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("BATCH-DOMAIN-UPDATE");
    let meta_hash = f.hash_str("META-DOMAIN-UPDATE");
    let (merkle_root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &meta_hash,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );

    let empty = String::from_str(&f.env, "");
    assert_eq!(
        f.client.try_update_brand_domain(&f.brand, &empty),
        Err(Ok(RegistryError::InvalidInput))
    );
    let oversized = "a".repeat(crate::MAX_DOMAIN_LEN as usize + 1);
    let oversized_domain = String::from_str(&f.env, &oversized);
    assert_eq!(
        f.client
            .try_update_brand_domain(&f.brand, &oversized_domain),
        Err(Ok(RegistryError::InvalidInput))
    );

    let new_domain = String::from_str(&f.env, "updated-brand.example");
    f.env.mock_auths(&[MockAuth {
        address: &f.bob,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "update_brand_domain",
            args: (f.brand.clone(), new_domain.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f
        .client
        .try_update_brand_domain(&f.brand, &new_domain)
        .is_err());

    f.env.mock_auths(&[MockAuth {
        address: &f.brand,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "update_brand_domain",
            args: (f.brand.clone(), new_domain.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    f.client.update_brand_domain(&f.brand, &new_domain);
    assert_eq!(
        f.env.events().all(),
        [BrandDomainUpdated {
            brand: f.brand.clone(),
            domain: new_domain.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );

    let record = f.client.get_brand(&f.brand).unwrap();
    assert_eq!(record.domain, new_domain);
    assert!(!record.verified);

    let next_batch = f.hash_str("BATCH-AFTER-DOMAIN-UPDATE");
    assert_eq!(
        f.client.try_commit_batch(
            &f.brand,
            &next_batch,
            &merkle_root,
            &12,
            &meta_hash,
            &1,
            &None,
            &None,
            &WarrantyTransferPolicy::Full,
        ),
        Err(Ok(RegistryError::BrandNotVerified))
    );
    assert_eq!(
        f.client
            .try_register_service_center(&f.brand, &f.service_center),
        Err(Ok(RegistryError::BrandNotVerified))
    );
    assert_eq!(f.client.get_unit(&unit_id).unwrap().owner, f.alice);
    let verification =
        f.client
            .verify_serial(&f.brand, &batch_id, &units[0].0, &units[0].3, &units[0].2);
    assert_eq!(verification.status, VerifyStatus::AuthenticActive);
    assert!(!verification.brand_verified);

    f.env.mock_all_auths();
    f.client.verify_brand(&f.brand);

    let reason_hash = f.hash_str("REVOKED-DOMAIN");
    f.env.mock_auths(&[MockAuth {
        address: &f.brand,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "revoke_brand_verification",
            args: (f.brand.clone(), reason_hash.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f
        .client
        .try_revoke_brand_verification(&f.brand, &reason_hash)
        .is_err());

    f.env.mock_auths(&[MockAuth {
        address: &f.admin,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "revoke_brand_verification",
            args: (f.brand.clone(), reason_hash.clone()).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    f.client.revoke_brand_verification(&f.brand, &reason_hash);
    assert_eq!(
        f.env.events().all(),
        [BrandVerificationRevoked {
            brand: f.brand.clone(),
            reason_hash: reason_hash.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert!(!f.client.get_brand(&f.brand).unwrap().verified);
    assert_eq!(
        f.client.try_commit_batch(
            &f.brand,
            &next_batch,
            &merkle_root,
            &12,
            &meta_hash,
            &1,
            &None,
            &None,
            &WarrantyTransferPolicy::Full,
        ),
        Err(Ok(RegistryError::BrandNotVerified))
    );
    assert_eq!(
        f.client
            .try_register_service_center(&f.brand, &f.service_center),
        Err(Ok(RegistryError::BrandNotVerified))
    );
    assert_eq!(f.client.get_unit(&unit_id).unwrap().owner, f.alice);
    let verification =
        f.client
            .verify_serial(&f.brand, &batch_id, &units[0].0, &units[0].3, &units[0].2);
    assert_eq!(verification.status, VerifyStatus::AuthenticActive);
    assert!(!verification.brand_verified);

    f.env.mock_all_auths();
    let notice_hash = f.hash_str("RECALL-NOTICE");
    f.client.recall_batch(&f.brand, &batch_id, &1, &notice_hash);
    let verification =
        f.client
            .verify_serial(&f.brand, &batch_id, &units[0].0, &units[0].3, &units[0].2);
    assert_eq!(verification.status, VerifyStatus::Recalled);
    assert!(!verification.brand_verified);
}

#[test]
fn test_merkle_batch_commit_and_lazy_activation() {
    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("BATCH-2026-Q4");
    let meta_hash = f.hash_str("ipfs://product-spec-v1");
    let (merkle_root, units) = f.build_sample_batch(5); // odd leaf count tests tree padding

    // Zero unit count rejected
    assert_eq!(
        f.client.try_commit_batch(
            &f.brand,
            &batch_id,
            &merkle_root,
            &12,
            &meta_hash,
            &0,
            &None,
            &None,
            &WarrantyTransferPolicy::Full
        ),
        Err(Ok(RegistryError::InvalidInput))
    );

    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &meta_hash,
        &5,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    // Duplicate batch rejected
    assert_eq!(
        f.client.try_commit_batch(
            &f.brand,
            &batch_id,
            &merkle_root,
            &12,
            &meta_hash,
            &5,
            &None,
            &None,
            &WarrantyTransferPolicy::Full
        ),
        Err(Ok(RegistryError::BatchExists))
    );

    // Verify every unit in the 5-unit batch passes `verify_serial` as AuthenticInactive before activation
    for (serial_hash, _secret_bytes, secret_hash, proof) in units.iter() {
        let res = f
            .client
            .verify_serial(&f.brand, &batch_id, serial_hash, proof, secret_hash);
        assert_eq!(res.status, VerifyStatus::AuthenticInactive);
        assert!(res.brand_verified);
        assert!(res.proof_valid);
        assert!(!res.activated);
        assert!(!res.warranty_valid);
    }

    // Wrong secret fails activation
    let (ref serial0, ref secret0, ref secret_hash0, ref proof0) = units[0];
    let wrong_secret = Bytes::from_slice(&f.env, b"WRONG-SECRET");
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            serial0,
            proof0,
            &wrong_secret,
            &f.alice
        ),
        Err(Ok(RegistryError::InvalidProof))
    );

    // Wrong serial fails activation
    let fake_serial = f.hash_str("SN-FAKE");
    assert_eq!(
        f.client
            .try_activate(&f.brand, &batch_id, &fake_serial, proof0, secret0, &f.alice),
        Err(Ok(RegistryError::InvalidProof))
    );

    // Overly deep proof rejected cleanly
    let mut huge_proof = Vec::new(&f.env);
    for _ in 0..=MAX_PROOF_DEPTH {
        huge_proof.push_back(f.hash_str("NODE"));
    }
    assert_eq!(
        f.client
            .try_activate(&f.brand, &batch_id, serial0, &huge_proof, secret0, &f.alice),
        Err(Ok(RegistryError::InvalidProof))
    );

    // Valid activation succeeds
    let unit_id = f
        .client
        .activate(&f.brand, &batch_id, serial0, proof0, secret0, &f.alice);
    assert_eq!(
        unit_id,
        f.client.compute_unit_id(&f.brand, &batch_id, serial0)
    );

    let unit_view = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(unit_view.owner, f.alice);
    assert_eq!(unit_view.status, UnitStatus::Active);
    assert_eq!(unit_view.activated_at, 1_700_000_000);
    assert_eq!(
        unit_view.warranty_expiry,
        1_700_000_000 + 12 * SECONDS_PER_MONTH
    );
    assert!(unit_view.warranty_valid);
    assert!(f.client.is_warranty_valid(&unit_id));

    // Public verify now reports AuthenticActive
    let res_after = f
        .client
        .verify_serial(&f.brand, &batch_id, serial0, proof0, secret_hash0);
    assert_eq!(res_after.status, VerifyStatus::AuthenticActive);
    assert!(res_after.activated);
    assert_eq!(res_after.owner, Some(f.alice.clone()));

    // Double activation fails with UnitAlreadyActivated
    assert_eq!(
        f.client
            .try_activate(&f.brand, &batch_id, serial0, proof0, secret0, &f.bob),
        Err(Ok(RegistryError::UnitAlreadyActivated))
    );

    // Reporting duplicate attempt with valid physical secret increments counter & emits event
    let attempts = f
        .client
        .report_duplicate_attempt(&f.bob, &f.brand, &batch_id, serial0, proof0, secret0);
    assert_eq!(attempts, 1);
    assert_eq!(f.env.events().all().events().len(), 1);
    assert_eq!(f.client.get_unit(&unit_id).unwrap().duplicate_attempts, 1);
}

fn deterministic_bytes32(state: &mut u64) -> [u8; 32] {
    let mut output = [0u8; 32];
    for chunk in output.chunks_mut(8) {
        *state ^= *state << 13;
        *state ^= *state >> 7;
        *state ^= *state << 17;
        chunk.copy_from_slice(&state.to_le_bytes()[..chunk.len()]);
    }
    output
}

fn build_test_merkle_tree(
    env: &Env,
    leaves: &[BytesN<32>],
) -> (BytesN<32>, std::vec::Vec<Vec<BytesN<32>>>) {
    let mut layers: std::vec::Vec<std::vec::Vec<BytesN<32>>> = std::vec![leaves.to_vec()];
    while layers.last().unwrap().len() > 1 {
        let current = layers.last().unwrap();
        let mut next = std::vec::Vec::new();
        let mut index = 0usize;
        while index < current.len() {
            let left = &current[index];
            let right = if index + 1 < current.len() {
                &current[index + 1]
            } else {
                &current[index]
            };
            next.push(hash_pair(env, left, right));
            index += 2;
        }
        layers.push(next);
    }

    let root = layers.last().unwrap()[0].clone();
    let mut proofs = std::vec::Vec::with_capacity(leaves.len());
    for leaf_index in 0..leaves.len() {
        let mut proof = Vec::new(env);
        let mut index = leaf_index;
        for layer in layers.iter().take(layers.len() - 1) {
            let sibling = if index % 2 == 0 {
                if index + 1 < layer.len() {
                    index + 1
                } else {
                    index
                }
            } else {
                index - 1
            };
            proof.push_back(layer[sibling].clone());
            index /= 2;
        }
        proofs.push(proof);
    }
    (root, proofs)
}

#[test]
fn test_merkle_verify_proof_properties_for_sizes_one_through_sixty_four() {
    let env = Env::default();
    let mut state = 0x9e37_79b9_7f4a_7c15u64;

    for size in 1..=64usize {
        env.cost_estimate().budget().reset_unlimited();
        let leaves: std::vec::Vec<BytesN<32>> = (0..size)
            .map(|_| BytesN::from_array(&env, &deterministic_bytes32(&mut state)))
            .collect();
        let (root, proofs) = build_test_merkle_tree(&env, &leaves);

        assert_eq!(proofs.len(), size);
        for (index, leaf) in leaves.iter().enumerate() {
            let proof = &proofs[index];
            assert!(verify_proof(&env, &root, leaf, proof));

            let mut flipped_leaf_bytes = leaf.to_array();
            flipped_leaf_bytes[index % 32] ^= 1 << (index % 8);
            let flipped_leaf = BytesN::from_array(&env, &flipped_leaf_bytes);
            assert!(!verify_proof(&env, &root, &flipped_leaf, proof));

            let mut flipped_root_bytes = root.to_array();
            flipped_root_bytes[(index + 7) % 32] ^= 0x80;
            let flipped_root = BytesN::from_array(&env, &flipped_root_bytes);
            assert!(!verify_proof(&env, &flipped_root, leaf, proof));

            if proof.is_empty() {
                assert_eq!(size, 1);
                assert_eq!(root, *leaf);
            } else {
                let mut tampered = proof.clone();
                let proof_index = (index % (tampered.len() as usize)) as u32;
                let mut sibling = tampered.get(proof_index).unwrap().to_array();
                sibling[(index + 3) % 32] ^= 0x01;
                tampered.set(proof_index, BytesN::from_array(&env, &sibling));
                assert!(!verify_proof(&env, &root, leaf, &tampered));
            }
        }
    }
}

#[test]
fn test_merkle_verify_proof_depth_zero_max_depth_and_bit_flips() {
    let env = Env::default();
    let leaf_byte = [0x11u8; 32];
    let leaf = BytesN::from_array(&env, &leaf_byte);
    let empty_proof = Vec::new(&env);

    assert!(verify_proof(&env, &leaf, &leaf, &empty_proof));
    let mut different_leaf_bytes = leaf_byte;
    different_leaf_bytes[0] ^= 0x01;
    assert!(!verify_proof(
        &env,
        &leaf,
        &BytesN::from_array(&env, &different_leaf_bytes),
        &empty_proof
    ));

    let mut state = 0x243f_6a88_85a3_08d3u64;
    let mut proof = Vec::new(&env);
    let mut computed = leaf_byte;
    for _ in 0..MAX_PROOF_DEPTH {
        let sibling = BytesN::from_array(&env, &deterministic_bytes32(&mut state));
        computed = hash_pair(&env, &BytesN::from_array(&env, &computed), &sibling).to_array();
        proof.push_back(sibling);
    }
    let root = BytesN::from_array(&env, &computed);
    assert_eq!(proof.len(), MAX_PROOF_DEPTH);
    assert!(verify_proof(&env, &root, &leaf, &proof));

    for position in 0..(MAX_PROOF_DEPTH as usize) {
        let mut tampered = proof.clone();
        let mut sibling = tampered.get(position as u32).unwrap().to_array();
        sibling[position % 32] ^= 1 << (position % 8);
        tampered.set(position as u32, BytesN::from_array(&env, &sibling));
        assert!(!verify_proof(&env, &root, &leaf, &tampered));
    }

    let mut flipped_leaf_bytes = leaf_byte;
    flipped_leaf_bytes[31] ^= 0x01;
    assert!(!verify_proof(
        &env,
        &root,
        &BytesN::from_array(&env, &flipped_leaf_bytes),
        &proof
    ));

    let mut too_deep = proof.clone();
    too_deep.push_back(BytesN::from_array(&env, &[0u8; 32]));
    assert!(!verify_proof(&env, &root, &leaf, &too_deep));
}

#[test]
fn test_commit_reveal_activation_prevents_frontrunning_and_premature_reveal() {
    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("BATCH-COMMIT-REVEAL");
    let meta_hash = f.hash_str("META-COMMIT-REVEAL");
    let (merkle_root, units) = f.build_sample_batch(3);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &meta_hash,
        &3,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert!(
        !f.client
            .get_batch(&f.brand, &batch_id)
            .unwrap()
            .require_commit_reveal
    );
    f.client
        .set_require_commit_reveal(&f.brand, &batch_id, &true);
    assert!(
        f.client
            .get_batch(&f.brand, &batch_id)
            .unwrap()
            .require_commit_reveal
    );

    let (ref serial0, ref secret0, _, ref proof0) = units[0];
    let unit0 = f.client.compute_unit_id(&f.brand, &batch_id, serial0);
    assert_eq!(
        f.client
            .try_activate(&f.brand, &batch_id, serial0, proof0, secret0, &f.alice),
        Err(Ok(RegistryError::CommitRevealRequired))
    );

    let salt0 = Bytes::from_slice(&f.env, b"alice-salt-0");
    let commitment0 = f.activation_commitment(&f.alice, &unit0, secret0, &salt0);
    f.client.commit_activation(&f.alice, &commitment0);
    assert_eq!(
        f.client.try_commit_activation(&f.alice, &commitment0),
        Err(Ok(RegistryError::CommitmentAlreadyExists))
    );

    assert_eq!(
        f.client
            .try_reveal_activation(&f.brand, &batch_id, serial0, proof0, secret0, &salt0, &f.alice),
        Err(Ok(RegistryError::CommitRevealTooEarly))
    );
    f.env.ledger().with_mut(|li| li.sequence_number += 1);
    assert_eq!(
        f.client
            .try_reveal_activation(&f.brand, &batch_id, serial0, proof0, secret0, &salt0, &f.alice),
        Err(Ok(RegistryError::CommitRevealTooEarly))
    );
    f.env.ledger().with_mut(|li| li.sequence_number += 1);

    // A frontrunner cannot claim the unit because the commitment is bound to Alice's address.
    assert_eq!(
        f.client
            .try_reveal_activation(&f.brand, &batch_id, serial0, proof0, secret0, &salt0, &f.bob),
        Err(Ok(RegistryError::CommitmentNotFound))
    );

    let activated = f.client.reveal_activation(
        &f.brand, &batch_id, serial0, proof0, secret0, &salt0, &f.alice,
    );
    assert_eq!(activated, unit0);
    assert_eq!(f.client.get_unit(&unit0).unwrap().owner, f.alice);
    assert_eq!(
        f.client
            .try_reveal_activation(&f.brand, &batch_id, serial0, proof0, secret0, &salt0, &f.alice),
        Err(Ok(RegistryError::CommitmentNotFound))
    );

    let (ref serial1, ref secret1, _, ref proof1) = units[1];
    let unit1 = f.client.compute_unit_id(&f.brand, &batch_id, serial1);
    let salt1 = Bytes::from_slice(&f.env, b"alice-salt-1");
    let commitment1 = f.activation_commitment(&f.alice, &unit1, secret1, &salt1);
    f.client.commit_activation(&f.alice, &commitment1);
    f.env.ledger().with_mut(|li| {
        li.sequence_number += crate::MIN_COMMIT_DELAY_LEDGERS;
        li.timestamp += crate::storage::ACTIVATION_COMMITMENT_TTL_SECONDS + 1;
    });
    assert_eq!(
        f.client
            .try_reveal_activation(&f.brand, &batch_id, serial1, proof1, secret1, &salt1, &f.alice),
        Err(Ok(RegistryError::CommitmentExpired))
    );

    // Disabling the per-batch flag restores direct activation for remaining units.
    f.client
        .set_require_commit_reveal(&f.brand, &batch_id, &false);
    let (ref serial2, ref secret2, _, ref proof2) = units[2];
    let unit2 = f
        .client
        .activate(&f.brand, &batch_id, serial2, proof2, secret2, &f.alice);
    assert_eq!(
        unit2,
        f.client.compute_unit_id(&f.brand, &batch_id, serial2)
    );
    assert_eq!(f.client.get_unit(&unit2).unwrap().owner, f.alice);
}

#[test]
fn test_resale_transfer_offer_redeem_expiry_and_cancel() {
    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("BATCH-RESALE");
    let meta_hash = f.hash_str("META");
    let (merkle_root, units) = f.build_sample_batch(2);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &24,
        &meta_hash,
        &2,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let (ref serial0, ref secret0, _, ref proof0) = units[0];
    let unit_id = f
        .client
        .activate(&f.brand, &batch_id, serial0, proof0, secret0, &f.alice);
    let original_warranty_expiry = f.client.get_unit(&unit_id).unwrap().warranty_expiry;

    // Advance 30 days into warranty
    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);

    let transfer_code = Bytes::from_slice(&f.env, b"ONE-TIME-RESALE-CODE-8821");
    let code_hash = sha256_bytes(&f.env, &transfer_code);
    let now = f.env.ledger().timestamp();

    // Past expiry rejected
    assert_eq!(
        f.client
            .try_create_transfer_offer(&unit_id, &code_hash, &now),
        Err(Ok(RegistryError::InvalidInput))
    );

    // Create valid offer, then cancel it
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &(now + 3600));
    assert!(f.client.get_transfer_offer(&unit_id).is_some());
    f.client.cancel_transfer_offer(&unit_id);
    assert!(f.client.get_transfer_offer(&unit_id).is_none());
    assert_eq!(
        f.client
            .try_redeem_transfer(&unit_id, &transfer_code, &f.bob),
        Err(Ok(RegistryError::TransferOfferNotFound))
    );

    // Create another offer and test wrong code + expiry
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &(now + 3600));

    let bad_code = Bytes::from_slice(&f.env, b"WRONG-CODE");
    assert_eq!(
        f.client.try_redeem_transfer(&unit_id, &bad_code, &f.bob),
        Err(Ok(RegistryError::InvalidTransferCode))
    );

    // Advance past offer expiry
    f.env.ledger().with_mut(|li| li.timestamp = now + 3601);
    assert_eq!(
        f.client
            .try_redeem_transfer(&unit_id, &transfer_code, &f.bob),
        Err(Ok(RegistryError::TransferOfferExpired))
    );

    // Issue fresh offer and redeem successfully
    let now2 = f.env.ledger().timestamp();
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &(now2 + 7200));
    f.client.redeem_transfer(&unit_id, &transfer_code, &f.bob);

    let updated = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(updated.owner, f.bob);
    assert_eq!(updated.warranty_expiry, original_warranty_expiry);
    assert!(updated.warranty_valid);
    assert_eq!(updated.transfer_count, 1);
    assert!(f.client.get_transfer_offer(&unit_id).is_none());
}

fn activate_policy_unit(
    f: &TestFixture<'_>,
    label: &str,
    policy: WarrantyTransferPolicy,
) -> BytesN<32> {
    f.setup_verified_brand();
    let batch_id = f.hash_str(&std::format!("POLICY-BATCH-{}", label));
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &24,
        &f.hash_str("META"),
        &1,
        &None,
        &None,
        &policy,
    );
    f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    )
}

fn resale_unit(f: &TestFixture<'_>, unit_id: &BytesN<32>, code_label: &str, new_owner: &Address) {
    let code = Bytes::from_slice(&f.env, code_label.as_bytes());
    let code_hash = sha256_bytes(&f.env, &code);
    let now = f.env.ledger().timestamp();
    f.client
        .create_transfer_offer(unit_id, &code_hash, &(now + 3600));
    f.client.redeem_transfer(unit_id, &code, new_owner);
}

#[test]
fn test_resale_transfer_full_policy_across_multiple_resales() {
    let f = TestFixture::setup();
    let unit_id = activate_policy_unit(&f, "FULL", WarrantyTransferPolicy::Full);
    let initial_expiry = f.client.get_unit(&unit_id).unwrap().warranty_expiry;

    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);
    resale_unit(&f, &unit_id, "FULL-RESALE-1", &f.bob);
    let first = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(first.owner, f.bob);
    assert_eq!(first.warranty_expiry, initial_expiry);
    assert_eq!(first.transfer_count, 1);

    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);
    resale_unit(&f, &unit_id, "FULL-RESALE-2", &f.alice);
    let second = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(second.owner, f.alice);
    assert_eq!(second.warranty_expiry, initial_expiry);
    assert_eq!(second.transfer_count, 2);
    assert!(second.warranty_valid);
}

#[test]
fn test_resale_transfer_void_on_resale_policy_across_multiple_resales() {
    let f = TestFixture::setup();
    let unit_id = activate_policy_unit(&f, "VOID", WarrantyTransferPolicy::VoidOnResale);

    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);
    let first_resale_at = f.env.ledger().timestamp();
    resale_unit(&f, &unit_id, "VOID-RESALE-1", &f.bob);
    let first = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(first.warranty_expiry, first_resale_at.saturating_sub(1));
    assert!(!first.warranty_valid);
    assert!(!f.client.is_warranty_valid(&unit_id));
    assert_eq!(
        f.client.try_file_claim(&unit_id, &f.service_center),
        Err(Ok(RegistryError::WarrantyExpired))
    );

    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);
    let second_resale_at = f.env.ledger().timestamp();
    resale_unit(&f, &unit_id, "VOID-RESALE-2", &f.alice);
    let second = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(second.owner, f.alice);
    assert_eq!(second.warranty_expiry, second_resale_at.saturating_sub(1));
    assert_eq!(second.transfer_count, 2);
    assert!(!second.warranty_valid);
    assert!(!f.client.is_warranty_valid(&unit_id));
}

#[test]
fn test_resale_transfer_cap_remaining_months_policy_across_multiple_resales() {
    let f = TestFixture::setup();
    let unit_id = activate_policy_unit(&f, "CAP", WarrantyTransferPolicy::CapRemainingMonths(6));
    let activation = f.client.get_unit(&unit_id).unwrap().activated_at;

    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);
    let first_resale_at = f.env.ledger().timestamp();
    resale_unit(&f, &unit_id, "CAP-RESALE-1", &f.bob);
    let first = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(
        first.warranty_expiry,
        first_resale_at + 6 * SECONDS_PER_MONTH
    );
    assert!(first.warranty_expiry < activation + 24 * SECONDS_PER_MONTH);
    assert!(first.warranty_valid);
    assert_eq!(first.transfer_count, 1);

    // Extending coverage does not bypass the cap on the next resale.
    f.client.extend_warranty(&f.brand, &unit_id, &6);
    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);
    let second_resale_at = f.env.ledger().timestamp();
    resale_unit(&f, &unit_id, "CAP-RESALE-2", &f.alice);
    let second = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(second.owner, f.alice);
    assert_eq!(
        second.warranty_expiry,
        second_resale_at + 6 * SECONDS_PER_MONTH
    );
    assert_eq!(second.transfer_count, 2);
    assert!(second.warranty_valid);
}

#[test]
fn test_legacy_batch_backfills_full_warranty_transfer_policy() {
    use soroban_sdk::{Map, Symbol};

    let f = TestFixture::setup();
    let unit_id = activate_policy_unit(&f, "LEGACY-POLICY", WarrantyTransferPolicy::VoidOnResale);
    let unit = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(unit.batch_id.len(), 32);

    let batch_id = unit.batch_id;
    let batch = f.client.get_batch(&f.brand, &batch_id).unwrap();
    assert_eq!(
        batch.warranty_transfer_policy,
        WarrantyTransferPolicy::VoidOnResale
    );
    let value: Val = batch.into_val(&f.env);
    let mut fields = Map::<Symbol, Val>::try_from_val(&f.env, &value).unwrap();
    fields.remove(Symbol::new(&f.env, "warranty_transfer_policy"));
    f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Batch(f.brand.clone(), batch_id.clone()), &fields);
    });

    let restored = f.client.get_batch(&f.brand, &batch_id).unwrap();
    assert_eq!(
        restored.warranty_transfer_policy,
        WarrantyTransferPolicy::Full
    );
}

#[test]
fn test_warranty_boundary_and_claims_workflow() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    f.client.set_max_claims_per_unit(&2);

    let batch_id = f.hash_str("BATCH-CLAIMS");
    let meta_hash = f.hash_str("META");
    let (merkle_root, units) = f.build_sample_batch(2);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &6,
        &meta_hash,
        &2,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let (ref serial0, ref secret0, _, ref proof0) = units[0];
    let unit_id = f
        .client
        .activate(&f.brand, &batch_id, serial0, proof0, secret0, &f.alice);

    // Unauthorized service center rejected
    let rogue_sc = Address::generate(&f.env);
    assert_eq!(
        f.client.try_file_claim(&unit_id, &rogue_sc),
        Err(Ok(RegistryError::ServiceCenterNotAuthorized))
    );

    // Claim #1 filed and repaired
    let claim1_id = f.client.file_claim(&unit_id, &f.service_center);
    assert_eq!(claim1_id, 1);
    assert_eq!(
        f.client.try_file_claim(&unit_id, &f.service_center),
        Err(Ok(RegistryError::ClaimAlreadyPending))
    );
    assert_eq!(
        f.client.get_claim(&unit_id, &claim1_id).unwrap().outcome,
        ClaimOutcome::Pending
    );

    let report1 = f.hash_str("report-battery-repaired.pdf");
    assert_eq!(
        f.client
            .try_resolve_claim(&unit_id, &claim1_id, &ClaimOutcome::Pending, &report1),
        Err(Ok(RegistryError::InvalidInput))
    );
    f.client
        .resolve_claim(&unit_id, &claim1_id, &ClaimOutcome::Repaired, &report1);

    // Cannot resolve twice
    assert_eq!(
        f.client
            .try_resolve_claim(&unit_id, &claim1_id, &ClaimOutcome::Approved, &report1),
        Err(Ok(RegistryError::ClaimAlreadyResolved))
    );

    // Exact warranty expiry boundary is still valid
    let expiry = f.client.get_unit(&unit_id).unwrap().warranty_expiry;
    f.env.ledger().with_mut(|li| li.timestamp = expiry);
    assert!(f.client.is_warranty_valid(&unit_id));

    // Claim #2 at exact boundary succeeds
    let claim2_id = f.client.file_claim(&unit_id, &f.service_center);
    assert_eq!(claim2_id, 2);

    // Claim #3 hits ClaimLimitReached (limit = 2)
    assert_eq!(
        f.client.try_file_claim(&unit_id, &f.service_center),
        Err(Ok(RegistryError::ClaimLimitReached))
    );

    // Resolving Claim #2 with Replaced retires the unit
    let report2 = f.hash_str("report-unit-replaced.pdf");
    f.client
        .resolve_claim(&unit_id, &claim2_id, &ClaimOutcome::Replaced, &report2);
    let retired_view = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(retired_view.status, UnitStatus::Retired);
    assert!(!f.client.is_warranty_valid(&unit_id));

    // Activate unit #2 and test WarrantyExpired 1 second past expiry
    let (ref serial1, ref secret1, _, ref proof1) = units[1];
    let unit2_id = f
        .client
        .activate(&f.brand, &batch_id, serial1, proof1, secret1, &f.bob);
    let expiry2 = f.client.get_unit(&unit2_id).unwrap().warranty_expiry;
    f.env.ledger().with_mut(|li| li.timestamp = expiry2 + 1);
    assert!(!f.client.is_warranty_valid(&unit2_id));
    assert_eq!(
        f.client.try_file_claim(&unit2_id, &f.service_center),
        Err(Ok(RegistryError::WarrantyExpired))
    );
}

#[test]
fn test_flag_unit_and_recall_batch_across_entrypoints() {
    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("BATCH-SAFETY");
    let meta_hash = f.hash_str("META");
    let (merkle_root, units) = f.build_sample_batch(3);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &meta_hash,
        &3,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    // Activate unit 0 and unit 1; leave unit 2 unactivated
    let u0 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    let u1 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[1].0,
        &units[1].3,
        &units[1].1,
        &f.bob,
    );

    // Flag unit 0 -> blocks transfer & claim and clears pending offer
    let code_hash = f.hash_str("CODE");
    f.client
        .create_transfer_offer(&u0, &code_hash, &(f.env.ledger().timestamp() + 1000));
    let flag_reason = f.hash_str("stolen-report-123");
    f.client.flag_unit(&u0, &flag_reason);

    assert!(f.client.get_transfer_offer(&u0).is_none());
    assert_eq!(f.client.get_unit(&u0).unwrap().status, UnitStatus::Flagged);
    assert!(!f.client.is_warranty_valid(&u0));
    assert_eq!(
        f.client
            .try_create_transfer_offer(&u0, &code_hash, &(f.env.ledger().timestamp() + 2000)),
        Err(Ok(RegistryError::UnitFlagged))
    );
    assert_eq!(
        f.client.try_file_claim(&u0, &f.service_center),
        Err(Ok(RegistryError::UnitFlagged))
    );

    // Recall entire batch -> affects active unit 1 AND unactivated unit 2
    let recall_reason = f.hash_str("thermal-safety-recall-2026");
    f.client
        .recall_batch(&f.brand, &batch_id, &1, &recall_reason);

    let u1_view = f.client.get_unit(&u1).unwrap();
    assert_eq!(u1_view.status, UnitStatus::Recalled);
    assert!(u1_view.batch_recalled);
    assert!(!f.client.is_warranty_valid(&u1));

    // Unactivated unit 2 cannot be activated and verifies as Recalled
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[2].0,
            &units[2].3,
            &units[2].1,
            &f.alice
        ),
        Err(Ok(RegistryError::BatchRecalled))
    );
    let v2 = f
        .client
        .verify_serial(&f.brand, &batch_id, &units[2].0, &units[2].3, &units[2].2);
    assert_eq!(v2.status, VerifyStatus::Recalled);
}

#[test]
fn test_report_stolen_blocks_operations_and_admin_unflag_recovers() {
    use crate::events::{UnitReportedStolen, UnitUnflagged};

    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("BATCH-STOLEN-REPORT");
    let meta_hash = f.hash_str("META");
    let (merkle_root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &meta_hash,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );

    let code_hash = f.hash_str("TRANSFER-CODE");
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &(f.env.ledger().timestamp() + 1000));
    let before = f.client.get_unit(&unit_id).unwrap();
    let report_hash = f.hash_str("stolen-report");

    f.client.report_stolen(&unit_id, &report_hash);

    assert_eq!(
        f.env.events().all(),
        [UnitReportedStolen {
            unit_id: unit_id.clone(),
            report_hash: report_hash.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert!(f.client.get_transfer_offer(&unit_id).is_none());
    let flagged = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(flagged.status, UnitStatus::Flagged);
    assert_eq!(flagged.history_len, before.history_len + 1);
    assert!(!f.client.is_warranty_valid(&unit_id));
    assert_eq!(
        f.client.try_create_transfer_offer(
            &unit_id,
            &code_hash,
            &(f.env.ledger().timestamp() + 2000)
        ),
        Err(Ok(RegistryError::UnitFlagged))
    );
    assert_eq!(
        f.client.try_file_claim(&unit_id, &f.service_center),
        Err(Ok(RegistryError::UnitFlagged))
    );

    let resolution_hash = f.hash_str("recovered-unit");
    f.client.unflag_unit(&f.brand, &unit_id, &resolution_hash);
    assert_eq!(
        f.env.events().all(),
        [UnitUnflagged {
            unit_id: unit_id.clone(),
            resolution_hash: resolution_hash.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert_eq!(
        f.client.get_unit(&unit_id).unwrap().status,
        UnitStatus::Active
    );
    assert!(f.client.is_warranty_valid(&unit_id));

    assert_eq!(
        f.client
            .try_unflag_unit(&f.brand, &unit_id, &f.hash_str("already-active")),
        Err(Ok(RegistryError::InvalidInput))
    );

    f.client
        .report_stolen(&unit_id, &f.hash_str("stolen-again"));
    f.client
        .recall_batch(&f.brand, &batch_id, &1, &f.hash_str("recall-after-stolen"));
    assert_eq!(
        f.client
            .try_unflag_unit(&f.brand, &unit_id, &f.hash_str("cannot-revive-recall")),
        Err(Ok(RegistryError::BatchRecalled))
    );
}

#[test]
fn test_unflag_unit_requires_brand_governance() {
    use crate::types::{BrandAction, BrandAdminConfig};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-GOVERNED-UNFLAG");
    let (merkle_root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &f.hash_str("META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.bob.clone()]),
            threshold: 2,
        },
    );

    f.client
        .report_stolen(&unit_id, &f.hash_str("stolen-under-multisig"));
    let resolution_hash = f.hash_str("multisig-resolution");
    assert_eq!(
        f.client
            .try_unflag_unit(&f.brand, &unit_id, &resolution_hash),
        Err(Ok(RegistryError::NotAuthorized))
    );

    let proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::UnflagUnit(unit_id.clone(), resolution_hash),
    );
    assert_eq!(
        f.client.get_unit(&unit_id).unwrap().status,
        UnitStatus::Flagged
    );
    assert!(f.client.approve_brand_action(&f.bob, &f.brand, &proposal));
    assert_eq!(
        f.client.get_unit(&unit_id).unwrap().status,
        UnitStatus::Active
    );

    f.client
        .report_stolen(&unit_id, &f.hash_str("stolen-before-recall"));
    let recall_proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::RecallBatch(batch_id.clone(), 3, f.hash_str("recall-batch")),
    );
    assert!(f
        .client
        .approve_brand_action(&f.bob, &f.brand, &recall_proposal));
    assert_eq!(
        f.client.try_propose_brand_action(
            &f.brand,
            &f.brand,
            &BrandAction::UnflagUnit(unit_id, f.hash_str("blocked-by-recall")),
        ),
        Err(Ok(RegistryError::BatchRecalled))
    );
}

#[test]
fn test_recall_amendment_escalates_and_preserves_original_timestamp() {
    use crate::events::BatchRecallAmended;

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-RECALL-AMEND");
    let (merkle_root, _) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &f.hash_str("META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let initial_notice = f.hash_str("cosmetic-recall");
    let recalled_at = f.env.ledger().timestamp();
    f.client
        .recall_batch(&f.brand, &batch_id, &3, &initial_notice);
    assert_eq!(
        f.client
            .try_recall_batch(&f.brand, &batch_id, &1, &f.hash_str("duplicate")),
        Err(Ok(RegistryError::BatchRecalled))
    );
    let initial = f.client.get_batch_recall_info(&f.brand, &batch_id).unwrap();
    assert_eq!(initial.recalled_at, recalled_at);
    assert_eq!(initial.amended_at, None);

    f.env.ledger().with_mut(|li| li.timestamp += 120);
    let functional_notice = f.hash_str("functional-recall");
    f.client
        .amend_recall(&f.brand, &batch_id, &2, &functional_notice);
    assert_eq!(
        f.env.events().all(),
        [BatchRecallAmended {
            brand: f.brand.clone(),
            batch_id: batch_id.clone(),
            severity: 2,
            notice_hash: functional_notice.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    let functional = f.client.get_batch_recall_info(&f.brand, &batch_id).unwrap();
    assert_eq!(functional.severity, 2);
    assert_eq!(functional.notice_hash, functional_notice);
    assert_eq!(functional.recalled_at, recalled_at);
    assert_eq!(functional.amended_at, Some(f.env.ledger().timestamp()));

    f.env.ledger().with_mut(|li| li.timestamp += 45);
    let critical_notice = f.hash_str("critical-recall");
    f.client
        .amend_recall(&f.brand, &batch_id, &1, &critical_notice);
    let critical = f.client.get_batch_recall_info(&f.brand, &batch_id).unwrap();
    assert_eq!(critical.severity, 1);
    assert_eq!(critical.notice_hash, critical_notice);
    assert_eq!(critical.recalled_at, recalled_at);
    assert_eq!(critical.amended_at, Some(f.env.ledger().timestamp()));

    assert_eq!(
        f.client
            .try_amend_recall(&f.brand, &batch_id, &2, &f.hash_str("downgrade-attempt"),),
        Err(Ok(RegistryError::InvalidInput))
    );
    assert_eq!(
        f.client.get_batch_recall_info(&f.brand, &batch_id).unwrap(),
        critical
    );
    assert_eq!(
        f.client
            .try_amend_recall(&f.brand, &batch_id, &0, &f.hash_str("invalid-low")),
        Err(Ok(RegistryError::InvalidInput))
    );
    assert_eq!(
        f.client
            .try_amend_recall(&f.brand, &batch_id, &4, &f.hash_str("invalid-high")),
        Err(Ok(RegistryError::InvalidInput))
    );

    f.env.ledger().with_mut(|li| li.timestamp += 30);
    let final_notice = f.hash_str("maintained-critical-recall");
    f.client
        .amend_recall(&f.brand, &batch_id, &1, &final_notice);
    let maintained = f.client.get_batch_recall_info(&f.brand, &batch_id).unwrap();
    assert_eq!(maintained.severity, 1);
    assert_eq!(maintained.notice_hash, final_notice);
    assert_eq!(maintained.recalled_at, recalled_at);
    assert_eq!(maintained.amended_at, Some(f.env.ledger().timestamp()));
}

#[test]
fn test_multisig_recall_and_amendment_governance() {
    use crate::types::{BrandAction, BrandAdminConfig};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-MULTISIG-RECALL");
    let (merkle_root, _) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &f.hash_str("META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.bob.clone()]),
            threshold: 2,
        },
    );

    let initial_notice = f.hash_str("governed-recall");
    let recall_proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::RecallBatch(batch_id.clone(), 3, initial_notice),
    );
    assert!(f
        .client
        .approve_brand_action(&f.bob, &f.brand, &recall_proposal));
    let recalled_at = f
        .client
        .get_batch_recall_info(&f.brand, &batch_id)
        .unwrap()
        .recalled_at;

    assert_eq!(
        f.client.try_propose_brand_action(
            &f.brand,
            &f.brand,
            &BrandAction::RecallBatch(batch_id.clone(), 3, f.hash_str("duplicate-recall")),
        ),
        Err(Ok(RegistryError::BatchRecalled))
    );

    let amended_notice = f.hash_str("governed-amendment");
    let amend_proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::AmendRecall(batch_id.clone(), 1, amended_notice.clone()),
    );
    assert!(f
        .client
        .approve_brand_action(&f.bob, &f.brand, &amend_proposal));
    let amended = f.client.get_batch_recall_info(&f.brand, &batch_id).unwrap();
    assert_eq!(amended.severity, 1);
    assert_eq!(amended.notice_hash, amended_notice);
    assert_eq!(amended.recalled_at, recalled_at);
    assert!(amended.amended_at.is_some());

    assert_eq!(
        f.client.try_propose_brand_action(
            &f.brand,
            &f.brand,
            &BrandAction::AmendRecall(batch_id, 2, f.hash_str("governed-downgrade")),
        ),
        Err(Ok(RegistryError::InvalidInput))
    );
}

#[test]
fn test_ttl_extension_and_strict_authorization() {
    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("BATCH-TTL");
    let meta_hash = f.hash_str("META");
    let (merkle_root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &24,
        &meta_hash,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );

    // Bump TTL helpers succeed and keep persistent storage well above baseline
    f.client.bump_batch_ttl(&f.brand, &batch_id);
    f.client.bump_unit_ttl(&unit_id);

    let unit_ttl = f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .get_ttl(&DataKey::Unit(unit_id.clone()))
    });
    assert!(unit_ttl > 100_000);

    // Test strict authorization without `mock_all_auths`:
    // Bob attempting to create a transfer offer on Alice's unit must trap on auth!
    let code_hash = f.hash_str("UNAUTHORIZED-OFFER");
    let expires_at = f.env.ledger().timestamp() + 3600;
    f.env.mock_auths(&[MockAuth {
        address: &f.bob,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "create_transfer_offer",
            args: (unit_id.clone(), code_hash.clone(), expires_at).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f
        .client
        .try_create_transfer_offer(&unit_id, &code_hash, &expires_at)
        .is_err());

    // Alice signing succeeds
    f.env.mock_auths(&[MockAuth {
        address: &f.alice,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "create_transfer_offer",
            args: (unit_id.clone(), code_hash.clone(), expires_at).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f
        .client
        .try_create_transfer_offer(&unit_id, &code_hash, &expires_at)
        .is_ok());
}

#[test]
fn test_batch_expiration() {
    use crate::types::BatchStatus;
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("PERISHABLES");
    let meta = f.hash_str("META");
    let (root, units) = f.build_sample_batch(3);
    let expiry = f.env.ledger().timestamp() + 100;
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &meta,
        &3,
        &Some(expiry),
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().status,
        BatchStatus::Active
    );
    f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.env.ledger().with_mut(|li| li.timestamp = expiry);
    f.client.activate(
        &f.brand,
        &batch_id,
        &units[1].0,
        &units[1].3,
        &units[1].1,
        &f.alice,
    );
    f.env.ledger().with_mut(|li| li.timestamp = expiry + 1);
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().status,
        BatchStatus::Expired
    );
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[2].0,
            &units[2].3,
            &units[2].1,
            &f.alice
        ),
        Err(Ok(RegistryError::BatchExpired))
    );
    let unit_id = f.client.compute_unit_id(&f.brand, &batch_id, &units[2].0);
    assert!(f.client.get_unit(&unit_id).is_none());
    f.client.recall_batch(&f.brand, &batch_id, &1, &meta);
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().status,
        BatchStatus::Recalled
    );
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[2].0,
            &units[2].3,
            &units[2].1,
            &f.alice
        ),
        Err(Ok(RegistryError::BatchRecalled))
    );
}

#[test]
fn test_batch_expiration_invalid_commit_and_no_expiry() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("NO-EXPIRY");
    let meta = f.hash_str("META");
    let (root, units) = f.build_sample_batch(1);
    let now = f.env.ledger().timestamp();
    for expiry in [0, now - 1, now] {
        assert_eq!(
            f.client.try_commit_batch(
                &f.brand,
                &batch_id,
                &root,
                &12,
                &meta,
                &1,
                &Some(expiry),
                &None,
                &WarrantyTransferPolicy::Full,
            ),
            Err(Ok(RegistryError::InvalidInput))
        );
        assert!(f.client.get_batch(&f.brand, &batch_id).is_none());
    }
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &meta,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().expires_at,
        None
    );
    f.env
        .ledger()
        .with_mut(|li| li.timestamp = now + SECONDS_PER_MONTH * 120);
    f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
}

#[test]
fn test_batch_expiration_legacy_storage() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("LEGACY");
    let (root, units) = f.build_sample_batch(1);
    let legacy = crate::storage::LegacyBatch {
        brand: f.brand.clone(),
        merkle_root: root,
        warranty_months: 12,
        product_meta_hash: f.hash_str("META"),
        unit_count: 1,
        created_at: f.env.ledger().timestamp(),
        recalled: false,
    };
    f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Batch(f.brand.clone(), batch_id.clone()), &legacy);
    });
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().expires_at,
        None
    );
    f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.client
        .recall_batch(&f.brand, &batch_id, &1, &f.hash_str("RECALL"));
    assert!(f.client.get_batch(&f.brand, &batch_id).unwrap().recalled);
}

fn activate_warranty_unit(f: &TestFixture<'_>, warranty_months: u32) -> BytesN<32> {
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-EXTENSION");
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &warranty_months,
        &f.hash_str("META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    )
}

#[test]
fn test_extend_warranty_active_and_audit_event() {
    use crate::events::WarrantyExtended;
    use soroban_sdk::events::Event;

    let f = TestFixture::setup();
    let unit_id = activate_warranty_unit(&f, 12);
    let before = f.client.get_unit(&unit_id).unwrap();
    f.env
        .ledger()
        .with_mut(|li| li.timestamp += SECONDS_PER_MONTH);

    let expected_end = before.warranty_expiry + 6 * SECONDS_PER_MONTH;
    assert_eq!(
        f.client.extend_warranty(&f.brand, &unit_id, &6),
        expected_end
    );
    assert_eq!(
        f.env.events().all(),
        [WarrantyExtended {
            unit_id: unit_id.clone(),
            added_months: 6,
            new_warranty_end: expected_end,
        }
        .to_xdr(&f.env, &f.contract_id)]
    );

    let after = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(after.warranty_expiry, expected_end);
    assert_eq!(after.activated_at, before.activated_at);
    assert_eq!(after.owner, before.owner);
    assert_eq!(after.claims_used, before.claims_used);
    assert_eq!(after.history_len, before.history_len + 1);
    assert!(after.warranty_valid);
    assert!(f.client.is_warranty_valid(&unit_id));
}

#[test]
fn test_extend_warranty_expired_uses_previous_expiry() {
    let f = TestFixture::setup();
    let unit_id = activate_warranty_unit(&f, 12);
    let old_end = f.client.get_unit(&unit_id).unwrap().warranty_expiry;
    f.env
        .ledger()
        .with_mut(|li| li.timestamp = old_end + 2 * SECONDS_PER_MONTH + 1);
    assert!(!f.client.is_warranty_valid(&unit_id));

    // A small extension can leave a lapsed warranty expired; it never resets to now.
    assert_eq!(
        f.client.extend_warranty(&f.brand, &unit_id, &1),
        old_end + SECONDS_PER_MONTH
    );
    assert!(!f.client.is_warranty_valid(&unit_id));
    assert_eq!(
        f.client.extend_warranty(&f.brand, &unit_id, &2),
        old_end + 3 * SECONDS_PER_MONTH
    );
    assert!(f.client.is_warranty_valid(&unit_id));
    assert_eq!(f.client.file_claim(&unit_id, &f.service_center), 1);
}

#[test]
fn test_extend_warranty_cap_and_invalid_months() {
    let f = TestFixture::setup();
    let unit_id = activate_warranty_unit(&f, 12);
    let before = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(
        f.client.try_extend_warranty(&f.brand, &unit_id, &0),
        Err(Ok(RegistryError::InvalidInput))
    );
    assert_eq!(
        f.client.try_extend_warranty(&f.brand, &unit_id, &u32::MAX),
        Err(Ok(RegistryError::WarrantyLimitReached))
    );
    assert_eq!(f.client.get_unit(&unit_id).unwrap(), before);

    f.client.extend_warranty(&f.brand, &unit_id, &100);
    let ceiling = before.activated_at + 120 * SECONDS_PER_MONTH;
    assert_eq!(f.client.extend_warranty(&f.brand, &unit_id, &8), ceiling);
    let at_cap = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(
        f.client.try_extend_warranty(&f.brand, &unit_id, &1),
        Err(Ok(RegistryError::WarrantyLimitReached))
    );
    assert_eq!(f.client.get_unit(&unit_id).unwrap(), at_cap);
}

#[test]
fn test_extend_warranty_requires_originating_brand_admin() {
    let f = TestFixture::setup();
    let unit_id = activate_warranty_unit(&f, 12);
    let before = f.client.get_unit(&unit_id).unwrap();
    let other_brand = Address::generate(&f.env);
    f.client
        .register_brand(&other_brand, &String::from_str(&f.env, "other.example"));
    assert_eq!(
        f.client.try_extend_warranty(&other_brand, &unit_id, &1),
        Err(Ok(RegistryError::NotAuthorized))
    );

    let rotated_admin = Address::generate(&f.env);
    f.client.rotate_brand_admin(&f.brand, &rotated_admin);
    let args: Vec<soroban_sdk::Val> = (f.brand.clone(), unit_id.clone(), 1u32).into_val(&f.env);
    // Owners, service centers, registry admins and the former brand key cannot authorize.
    for unauthorized in [&f.alice, &f.service_center, &f.admin, &f.brand] {
        f.env.mock_auths(&[MockAuth {
            address: unauthorized,
            invoke: &MockAuthInvoke {
                contract: &f.contract_id,
                fn_name: "extend_warranty",
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        assert!(f
            .client
            .try_extend_warranty(&f.brand, &unit_id, &1)
            .is_err());
        assert_eq!(f.client.get_unit(&unit_id).unwrap(), before);
    }
    f.env.mock_auths(&[MockAuth {
        address: &rotated_admin,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "extend_warranty",
            args,
            sub_invokes: &[],
        },
    }]);
    assert_eq!(
        f.client.extend_warranty(&f.brand, &unit_id, &1),
        before.warranty_expiry + SECONDS_PER_MONTH
    );
}

#[test]
fn test_extend_warranty_missing_and_nonoperational_units() {
    let f = TestFixture::setup();
    let unit_id = activate_warranty_unit(&f, 12);
    assert_eq!(
        f.client
            .try_extend_warranty(&f.brand, &f.hash_str("MISSING"), &1),
        Err(Ok(RegistryError::UnitNotFound))
    );
    for (status, error) in [
        (UnitStatus::Recalled, RegistryError::BatchRecalled),
        (UnitStatus::Retired, RegistryError::UnitRetired),
        (UnitStatus::Flagged, RegistryError::UnitFlagged),
    ] {
        f.env.as_contract(&f.contract_id, || {
            let mut unit = crate::storage::get_unit(&f.env, &unit_id).unwrap();
            unit.status = status;
            crate::storage::set_unit(&f.env, &unit_id, &unit);
        });
        let before = f.client.get_unit(&unit_id).unwrap();
        assert_eq!(
            f.client.try_extend_warranty(&f.brand, &unit_id, &1),
            Err(Ok(error))
        );
        assert_eq!(f.client.get_unit(&unit_id).unwrap(), before);
    }
    // A recalled batch also blocks extensions of a unit whose stored status is Active.
    f.env.as_contract(&f.contract_id, || {
        let mut unit = crate::storage::get_unit(&f.env, &unit_id).unwrap();
        unit.status = UnitStatus::Active;
        crate::storage::set_unit(&f.env, &unit_id, &unit);
    });
    let batch_id = f.client.get_unit(&unit_id).unwrap().batch_id;
    f.client
        .recall_batch(&f.brand, &batch_id, &1, &f.hash_str("RECALL"));
    assert_eq!(
        f.client.try_extend_warranty(&f.brand, &unit_id, &1),
        Err(Ok(RegistryError::BatchRecalled))
    );
}

#[test]
fn test_extend_warranty_refreshes_unit_ttl() {
    let f = TestFixture::setup();
    let unit_id = activate_warranty_unit(&f, 1);
    f.env
        .ledger()
        .with_mut(|li| li.sequence_number += 1_200_000);
    f.client.bump_unit_ttl(&unit_id);
    f.env.ledger().with_mut(|li| li.sequence_number += 800_000);
    let old_ttl = f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .get_ttl(&DataKey::Unit(unit_id.clone()))
    });
    f.client.extend_warranty(&f.brand, &unit_id, &6);
    let new_ttl = f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .get_ttl(&DataKey::Unit(unit_id.clone()))
    });
    assert!(new_ttl > old_ttl);
}
#[test]
fn test_merged_batch_metadata_and_expiration_storage() {
    use crate::types::BatchStatus;
    use soroban_sdk::{Map, Symbol, TryFromVal, Val};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("MERGED-BATCH");
    let (root, _) = f.build_sample_batch(1);
    let metadata = f.hash_str("DOCUMENT");
    let expiry = f.env.ledger().timestamp() + 100;
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &f.hash_str("META"),
        &1,
        &Some(expiry),
        &Some(metadata.clone()),
        &WarrantyTransferPolicy::Full,
    );
    let batch = f.client.get_batch(&f.brand, &batch_id).unwrap();
    assert_eq!(batch.expires_at, Some(expiry));
    assert_eq!(
        f.client.get_batch_metadata_cid(&f.brand, &batch_id),
        Some(metadata.clone())
    );

    // Preserve whichever optional feature was stored by an earlier contract version.
    for (omit_expiry, omit_metadata) in [(true, false), (false, true), (true, true)] {
        f.env.as_contract(&f.contract_id, || {
            let value: Val = batch.clone().into_val(&f.env);
            let mut fields = Map::<Symbol, Val>::try_from_val(&f.env, &value).unwrap();
            if omit_expiry {
                fields.remove(Symbol::new(&f.env, "expires_at"));
                fields.remove(Symbol::new(&f.env, "status"));
            }
            if omit_metadata {
                fields.remove(Symbol::new(&f.env, "metadata_cid"));
            }
            f.env
                .storage()
                .persistent()
                .set(&DataKey::Batch(f.brand.clone(), batch_id.clone()), &fields);
        });
        let restored = f.client.get_batch(&f.brand, &batch_id).unwrap();
        assert_eq!(
            restored.expires_at,
            if omit_expiry { None } else { Some(expiry) }
        );
        assert_eq!(
            restored.metadata_cid,
            if omit_metadata {
                None
            } else {
                Some(metadata.clone())
            }
        );
    }
    f.env.as_contract(&f.contract_id, || {
        crate::storage::set_batch(&f.env, &f.brand, &batch_id, &batch);
    });
    f.env.ledger().with_mut(|li| li.timestamp = expiry + 1);
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().status,
        BatchStatus::Expired
    );
    assert_eq!(
        f.client.get_batch_metadata_cid(&f.brand, &batch_id),
        Some(metadata)
    );
}

#[test]
fn test_merged_legacy_brand_governance() {
    use crate::{
        storage::LegacyBrand,
        types::{BrandAction, BrandAdminConfig},
    };

    let f = TestFixture::setup();
    let legacy = LegacyBrand {
        admin: f.brand.clone(),
        domain: String::from_str(&f.env, "legacy.example"),
        verified: true,
        registered_at: f.env.ledger().timestamp(),
    };
    f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Brand(f.brand.clone()), &legacy);
    });
    let config = BrandAdminConfig {
        admins: Vec::from_array(&f.env, [f.brand.clone(), f.alice.clone()]),
        threshold: 2,
    };
    f.client.configure_brand_admins(&f.brand, &config);
    assert_eq!(f.client.get_brand_admin_config(&f.brand), Some(config));
    assert_eq!(
        f.client
            .try_register_service_center(&f.brand, &f.service_center),
        Err(Ok(RegistryError::NotAuthorized)),
    );
    let proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::RegisterServiceCenter(f.service_center.clone()),
    );
    assert!(!f.client.is_service_center(&f.brand, &f.service_center));
    assert!(f.client.approve_brand_action(&f.alice, &f.brand, &proposal));
    assert!(f.client.is_service_center(&f.brand, &f.service_center));
}

#[test]
fn test_freeze_and_unfreeze_batch() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-FREEZE");
    let (root, units) = f.build_sample_batch(2);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &f.hash_str("META"),
        &2,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert!(!f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);

    let active_unit = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    let before = f.client.get_unit(&active_unit).unwrap();
    f.client.freeze_batch(&f.brand, &batch_id);
    assert_eq!(
        f.env.events().all(),
        [BatchFrozen {
            brand: f.brand.clone(),
            batch_id: batch_id.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert!(f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);

    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[1].0,
            &units[1].3,
            &units[1].1,
            &f.bob,
        ),
        Err(Ok(RegistryError::BatchFrozen))
    );
    assert_eq!(
        f.client.try_file_claim(&active_unit, &f.service_center),
        Err(Ok(RegistryError::BatchFrozen))
    );
    assert_eq!(f.client.get_unit(&active_unit).unwrap(), before);
    let inactive_unit = f.client.compute_unit_id(&f.brand, &batch_id, &units[1].0);
    assert!(f.client.get_unit(&inactive_unit).is_none());

    // Repeated freezes are harmless and do not emit another transition event.
    f.client.freeze_batch(&f.brand, &batch_id);
    assert!(f.env.events().all().events().is_empty());
    f.client.unfreeze_batch(&f.brand, &batch_id);
    assert_eq!(
        f.env.events().all(),
        [BatchUnfrozen {
            brand: f.brand.clone(),
            batch_id: batch_id.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert!(!f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);
    assert_eq!(
        f.client.activate(
            &f.brand,
            &batch_id,
            &units[1].0,
            &units[1].3,
            &units[1].1,
            &f.bob,
        ),
        inactive_unit
    );
    assert_eq!(f.client.file_claim(&active_unit, &f.service_center), 1);
    assert_eq!(
        f.client.get_unit(&active_unit).unwrap().warranty_expiry,
        before.warranty_expiry
    );
    f.client.unfreeze_batch(&f.brand, &batch_id);
    assert!(f.env.events().all().events().is_empty());
    assert_eq!(RegistryError::BatchFrozen as u32, 25);
}

#[test]
fn test_freeze_requires_current_brand_admin() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-FREEZE-AUTH");
    let root = f.hash_str("ROOT");
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    f.client.rotate_brand_admin(&f.brand, &f.bob);

    for method in ["freeze_batch", "unfreeze_batch"] {
        for signer in [&f.alice, &f.brand] {
            f.env.mock_auths(&[MockAuth {
                address: signer,
                invoke: &MockAuthInvoke {
                    contract: &f.contract_id,
                    fn_name: method,
                    args: (f.brand.clone(), batch_id.clone()).into_val(&f.env),
                    sub_invokes: &[],
                },
            }]);
            let result = if method == "freeze_batch" {
                f.client.try_freeze_batch(&f.brand, &batch_id)
            } else {
                f.client.try_unfreeze_batch(&f.brand, &batch_id)
            };
            assert!(result.is_err());
            assert_eq!(
                f.client.get_batch(&f.brand, &batch_id).unwrap().frozen,
                method == "unfreeze_batch"
            );
        }
        f.env.mock_auths(&[MockAuth {
            address: &f.bob,
            invoke: &MockAuthInvoke {
                contract: &f.contract_id,
                fn_name: method,
                args: (f.brand.clone(), batch_id.clone()).into_val(&f.env),
                sub_invokes: &[],
            },
        }]);
        if method == "freeze_batch" {
            f.client.freeze_batch(&f.brand, &batch_id);
        } else {
            f.client.unfreeze_batch(&f.brand, &batch_id);
        }
    }
}

#[test]
fn test_freeze_missing_batch_and_permanent_recall() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-FREEZE-RECALL");
    assert_eq!(
        f.client.try_freeze_batch(&f.brand, &batch_id),
        Err(Ok(RegistryError::BatchNotFound))
    );
    assert_eq!(
        f.client.try_unfreeze_batch(&f.brand, &batch_id),
        Err(Ok(RegistryError::BatchNotFound))
    );
    assert_eq!(
        f.client.try_freeze_batch(&f.bob, &batch_id),
        Err(Ok(RegistryError::BrandNotFound))
    );
    assert_eq!(
        f.client.try_unfreeze_batch(&f.bob, &batch_id),
        Err(Ok(RegistryError::BrandNotFound))
    );
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.client.freeze_batch(&f.brand, &batch_id);
    f.client
        .recall_batch(&f.brand, &batch_id, &3, &f.hash_str("RECALL"));
    assert_eq!(
        f.client.try_unfreeze_batch(&f.brand, &batch_id),
        Err(Ok(RegistryError::BatchRecalled))
    );
    assert_eq!(
        f.client.try_freeze_batch(&f.brand, &batch_id),
        Err(Ok(RegistryError::BatchRecalled))
    );
    assert!(f.client.get_batch(&f.brand, &batch_id).unwrap().recalled);
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[0].0,
            &units[0].3,
            &units[0].1,
            &f.bob,
        ),
        Err(Ok(RegistryError::BatchRecalled))
    );
    assert_eq!(
        f.client.try_file_claim(&unit_id, &f.service_center),
        Err(Ok(RegistryError::BatchRecalled))
    );
}

#[test]
fn test_freeze_legacy_batch_preserves_expiration() {
    use soroban_sdk::{Map, Symbol, TryFromVal, Val};
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("LEGACY-FREEZE-EXPIRATION");
    let (root, units) = f.build_sample_batch(2);
    let expiry = f.env.ledger().timestamp() + 100;
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &2,
        &Some(expiry),
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let batch = f.client.get_batch(&f.brand, &batch_id).unwrap();
    let value: Val = batch.into_val(&f.env);
    let mut fields = Map::<Symbol, Val>::try_from_val(&f.env, &value).unwrap();
    fields.remove(Symbol::new(&f.env, "frozen"));
    f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Batch(f.brand.clone(), batch_id.clone()), &fields);
    });
    let legacy = f.client.get_batch(&f.brand, &batch_id).unwrap();
    assert!(!legacy.frozen);
    assert_eq!(legacy.expires_at, Some(expiry));
    f.client.freeze_batch(&f.brand, &batch_id);
    assert!(f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[0].0,
            &units[0].3,
            &units[0].1,
            &f.alice,
        ),
        Err(Ok(RegistryError::BatchFrozen))
    );
    f.client.unfreeze_batch(&f.brand, &batch_id);
    f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );

    f.env.ledger().with_mut(|li| li.timestamp = expiry + 1);
    f.client.freeze_batch(&f.brand, &batch_id);
    f.client.unfreeze_batch(&f.brand, &batch_id);
    let expired = f.client.get_batch(&f.brand, &batch_id).unwrap();
    assert_eq!(expired.expires_at, Some(expiry));
    assert_eq!(expired.status, crate::types::BatchStatus::Expired);
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[1].0,
            &units[1].3,
            &units[1].1,
            &f.alice,
        ),
        Err(Ok(RegistryError::BatchExpired))
    );
}

#[test]
fn test_freeze_requires_multisig_approval() {
    use crate::types::{BrandAction, BrandAdminConfig};
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("MULTISIG-FREEZE");
    let (root, _) = f.build_sample_batch(1);
    let metadata = f.hash_str("METADATA");
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &Some(metadata.clone()),
        &WarrantyTransferPolicy::Full,
    );
    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.bob.clone()]),
            threshold: 2,
        },
    );
    assert_eq!(
        f.client.try_freeze_batch(&f.brand, &batch_id),
        Err(Ok(RegistryError::NotAuthorized))
    );
    let proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::FreezeBatch(batch_id.clone()),
    );
    assert!(!f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);
    assert_eq!(
        f.client
            .try_approve_brand_action(&f.alice, &f.brand, &proposal),
        Err(Ok(RegistryError::NotAuthorized))
    );
    assert!(f.client.approve_brand_action(&f.bob, &f.brand, &proposal));
    assert!(f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);
    assert_eq!(
        f.client.try_unfreeze_batch(&f.brand, &batch_id),
        Err(Ok(RegistryError::NotAuthorized))
    );
    let proposal = f.client.propose_brand_action(
        &f.bob,
        &f.brand,
        &BrandAction::UnfreezeBatch(batch_id.clone()),
    );
    assert!(f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);
    assert!(f.client.approve_brand_action(&f.brand, &f.brand, &proposal));
    let batch = f.client.get_batch(&f.brand, &batch_id).unwrap();
    assert!(!batch.frozen);
    assert_eq!(batch.metadata_cid, Some(metadata));
}

#[test]
fn test_freeze_preserves_unit_retirement_guard() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("RETIRED-FREEZE");
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.client.retire_unit(&f.alice, &unit_id, &1, &root);
    f.client.freeze_batch(&f.brand, &batch_id);
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[0].0,
            &units[0].3,
            &units[0].1,
            &f.alice
        ),
        Err(Ok(RegistryError::UnitRetired))
    );
    assert_eq!(
        f.client.try_file_claim(&unit_id, &f.service_center),
        Err(Ok(RegistryError::UnitRetired))
    );
}

#[test]
fn test_merkle_batch_commit_bounds() {
    use crate::types::MAX_WARRANTY_MONTHS;

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let (root, _) = f.build_sample_batch(1);
    let meta = f.hash_str("META");

    let zero_months_batch = f.hash_str("BATCH-WARRANTY-ZERO");
    f.client.commit_batch(
        &f.brand,
        &zero_months_batch,
        &root,
        &0,
        &meta,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert_eq!(
        f.client
            .get_batch(&f.brand, &zero_months_batch)
            .unwrap()
            .warranty_months,
        0
    );

    let max_months_batch = f.hash_str("BATCH-WARRANTY-MAX");
    f.client.commit_batch(
        &f.brand,
        &max_months_batch,
        &root,
        &MAX_WARRANTY_MONTHS,
        &meta,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert_eq!(
        f.client
            .get_batch(&f.brand, &max_months_batch)
            .unwrap()
            .warranty_months,
        MAX_WARRANTY_MONTHS
    );

    let over_limit_batch = f.hash_str("BATCH-WARRANTY-OVER");
    let u32_max_batch = f.hash_str("BATCH-WARRANTY-U32MAX");
    for (batch_id, months) in [
        (&over_limit_batch, MAX_WARRANTY_MONTHS + 1),
        (&u32_max_batch, u32::MAX),
    ] {
        assert_eq!(
            f.client.try_commit_batch(
                &f.brand,
                batch_id,
                &root,
                &months,
                &meta,
                &1,
                &None,
                &None,
                &WarrantyTransferPolicy::Full,
            ),
            Err(Ok(RegistryError::InvalidInput))
        );
        assert!(f.client.get_batch(&f.brand, batch_id).is_none());
    }

    let zero_root_batch = f.hash_str("BATCH-ZERO-ROOT");
    let zero_root = BytesN::from_array(&f.env, &[0u8; 32]);
    assert_eq!(
        f.client.try_commit_batch(
            &f.brand,
            &zero_root_batch,
            &zero_root,
            &12,
            &meta,
            &1,
            &None,
            &None,
            &WarrantyTransferPolicy::Full,
        ),
        Err(Ok(RegistryError::InvalidInput))
    );
    assert!(f.client.get_batch(&f.brand, &zero_root_batch).is_none());
}

#[test]
fn test_transfer_count_increments_and_respects_batch_caps() {
    use crate::{events::UnitTransferred, types::TRANSFER_COOLDOWN_SECONDS};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("BATCH-TRANSFER-CAPS");
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &24,
        &f.hash_str("META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );

    let code1 = Bytes::from_slice(&f.env, b"TRANSFER-CODE-ONE");
    let code_hash1 = sha256_bytes(&f.env, &code1);
    let now = f.env.ledger().timestamp();

    f.client.set_max_transfers(&f.brand, &batch_id, &Some(0));
    assert_eq!(
        f.client
            .try_create_transfer_offer(&unit_id, &code_hash1, &(now + 3600)),
        Err(Ok(RegistryError::TransferLimitReached))
    );

    f.client.set_max_transfers(&f.brand, &batch_id, &None);
    f.client
        .create_transfer_offer(&unit_id, &code_hash1, &(now + 3600));
    f.client.set_max_transfers(&f.brand, &batch_id, &Some(0));
    assert_eq!(
        f.client.try_redeem_transfer(&unit_id, &code1, &f.bob),
        Err(Ok(RegistryError::TransferLimitReached))
    );
    assert_eq!(f.client.get_unit(&unit_id).unwrap().owner, f.alice);
    assert_eq!(f.client.get_unit(&unit_id).unwrap().transfer_count, 0);

    f.client.set_max_transfers(&f.brand, &batch_id, &Some(1));
    f.client.redeem_transfer(&unit_id, &code1, &f.bob);
    assert_eq!(
        f.env.events().all(),
        [UnitTransferred {
            unit_id: unit_id.clone(),
            from: f.alice.clone(),
            to: f.bob.clone(),
            transfer_count: 1,
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    let after_first = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(after_first.owner, f.bob);
    assert_eq!(after_first.transfer_count, 1);

    let code2 = Bytes::from_slice(&f.env, b"TRANSFER-CODE-TWO");
    let code_hash2 = sha256_bytes(&f.env, &code2);
    let now2 = f.env.ledger().timestamp();
    assert_eq!(
        f.client
            .try_create_transfer_offer(&unit_id, &code_hash2, &(now2 + 3600)),
        Err(Ok(RegistryError::TransferLimitReached))
    );

    f.client.set_max_transfers(&f.brand, &batch_id, &Some(2));
    f.env
        .ledger()
        .with_mut(|li| li.timestamp += TRANSFER_COOLDOWN_SECONDS + 1);
    let now3 = f.env.ledger().timestamp();
    f.client
        .create_transfer_offer(&unit_id, &code_hash2, &(now3 + 3600));
    f.client.redeem_transfer(&unit_id, &code2, &f.alice);
    assert_eq!(
        f.env.events().all(),
        [UnitTransferred {
            unit_id: unit_id.clone(),
            from: f.bob.clone(),
            to: f.alice.clone(),
            transfer_count: 2,
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    let after_second = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(after_second.owner, f.alice);
    assert_eq!(after_second.transfer_count, 2);

    let now4 = f.env.ledger().timestamp();
    assert_eq!(
        f.client
            .try_create_transfer_offer(&unit_id, &code_hash1, &(now4 + 3600)),
        Err(Ok(RegistryError::TransferLimitReached))
    );

    f.client.set_max_transfers(&f.brand, &batch_id, &None);
    f.env
        .ledger()
        .with_mut(|li| li.timestamp += TRANSFER_COOLDOWN_SECONDS + 1);
    let now5 = f.env.ledger().timestamp();
    f.client
        .create_transfer_offer(&unit_id, &code_hash1, &(now5 + 3600));
    f.client.set_max_transfers(&f.brand, &batch_id, &Some(2));
    assert_eq!(
        f.client.try_redeem_transfer(&unit_id, &code1, &f.bob),
        Err(Ok(RegistryError::TransferLimitReached))
    );
}

#[test]
fn test_batch_max_claims_override_and_fallback() {
    use crate::events::BatchClaimLimitUpdated;

    let f = TestFixture::setup();
    f.setup_verified_brand();
    f.client.set_max_claims_per_unit(&2);

    let (root, units) = f.build_sample_batch(1);
    let meta = f.hash_str("META");

    let lower_batch = f.hash_str("BATCH-CLAIMS-LOWER");
    f.client.commit_batch(
        &f.brand,
        &lower_batch,
        &root,
        &12,
        &meta,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let lower_unit = f.client.activate(
        &f.brand,
        &lower_batch,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.client
        .set_batch_max_claims(&f.brand, &lower_batch, &Some(1));
    assert_eq!(
        f.env.events().all(),
        [BatchClaimLimitUpdated {
            brand: f.brand.clone(),
            batch_id: lower_batch.clone(),
            max_claims: Some(1),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert_eq!(
        f.client
            .get_batch(&f.brand, &lower_batch)
            .unwrap()
            .max_claims,
        Some(1)
    );
    assert_eq!(f.client.file_claim(&lower_unit, &f.service_center), 1);
    assert_eq!(
        f.client.try_file_claim(&lower_unit, &f.service_center),
        Err(Ok(RegistryError::ClaimLimitReached))
    );

    let higher_batch = f.hash_str("BATCH-CLAIMS-HIGHER");
    f.client.commit_batch(
        &f.brand,
        &higher_batch,
        &root,
        &12,
        &meta,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let higher_unit = f.client.activate(
        &f.brand,
        &higher_batch,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.client
        .set_batch_max_claims(&f.brand, &higher_batch, &Some(3));
    assert_eq!(f.client.file_claim(&higher_unit, &f.service_center), 1);
    f.client.resolve_claim(
        &higher_unit,
        &1,
        &ClaimOutcome::Repaired,
        &f.hash_str("CLAIM-1-RES"),
    );
    assert_eq!(f.client.file_claim(&higher_unit, &f.service_center), 2);
    f.client.resolve_claim(
        &higher_unit,
        &2,
        &ClaimOutcome::Repaired,
        &f.hash_str("CLAIM-2-RES"),
    );
    assert_eq!(f.client.file_claim(&higher_unit, &f.service_center), 3);
    f.client.resolve_claim(
        &higher_unit,
        &3,
        &ClaimOutcome::Repaired,
        &f.hash_str("CLAIM-3-RES"),
    );
    assert_eq!(
        f.client.try_file_claim(&higher_unit, &f.service_center),
        Err(Ok(RegistryError::ClaimLimitReached))
    );

    let fallback_batch = f.hash_str("BATCH-CLAIMS-FALLBACK");
    f.client.commit_batch(
        &f.brand,
        &fallback_batch,
        &root,
        &12,
        &meta,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let fallback_unit = f.client.activate(
        &f.brand,
        &fallback_batch,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.client
        .set_batch_max_claims(&f.brand, &fallback_batch, &Some(0));
    assert_eq!(
        f.client.try_file_claim(&fallback_unit, &f.service_center),
        Err(Ok(RegistryError::ClaimLimitReached))
    );
    f.client
        .set_batch_max_claims(&f.brand, &fallback_batch, &None);
    assert_eq!(
        f.client
            .get_batch(&f.brand, &fallback_batch)
            .unwrap()
            .max_claims,
        None
    );
    assert_eq!(f.client.file_claim(&fallback_unit, &f.service_center), 1);
    f.client.resolve_claim(
        &fallback_unit,
        &1,
        &ClaimOutcome::Repaired,
        &f.hash_str("FALLBACK-CLAIM-1-RES"),
    );
    assert_eq!(f.client.file_claim(&fallback_unit, &f.service_center), 2);
    f.client.resolve_claim(
        &fallback_unit,
        &2,
        &ClaimOutcome::Repaired,
        &f.hash_str("FALLBACK-CLAIM-2-RES"),
    );
    assert_eq!(
        f.client.try_file_claim(&fallback_unit, &f.service_center),
        Err(Ok(RegistryError::ClaimLimitReached))
    );
}

#[test]
fn test_batch_max_claims_multisig_governance() {
    use crate::types::{BrandAction, BrandAdminConfig};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("MULTISIG-CLAIM-LIMIT");
    let (root, _) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &f.hash_str("META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.bob.clone()]),
            threshold: 2,
        },
    );
    assert_eq!(
        f.client
            .try_set_batch_max_claims(&f.brand, &batch_id, &Some(1)),
        Err(Ok(RegistryError::NotAuthorized))
    );
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().max_claims,
        None
    );
    let proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::SetBatchMaxClaims(batch_id.clone(), Some(2)),
    );
    assert_eq!(
        f.client
            .try_approve_brand_action(&f.alice, &f.brand, &proposal),
        Err(Ok(RegistryError::NotAuthorized))
    );
    assert!(f.client.approve_brand_action(&f.bob, &f.brand, &proposal));
    assert_eq!(
        f.client.get_batch(&f.brand, &batch_id).unwrap().max_claims,
        Some(2)
    );
}

#[test]
fn test_registry_pause_circuit_breaker() {
    use crate::events::RegistryPaused;

    let f = TestFixture::setup();
    f.setup_verified_brand();
    assert!(!f.client.get_config().unwrap().paused);

    let batch_id = f.hash_str("BATCH-PAUSE-MAIN");
    let (root, units) = f.build_sample_batch(3);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &24,
        &f.hash_str("META"),
        &3,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit0 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    let unit1 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[1].0,
        &units[1].3,
        &units[1].1,
        &f.alice,
    );
    let pending_claim = f.client.file_claim(&unit0, &f.service_center);
    let expiry_before = f.client.get_unit(&unit0).unwrap().warranty_expiry;

    let redeem_code = Bytes::from_slice(&f.env, b"PAUSED-REDEEM-CODE");
    let redeem_hash = sha256_bytes(&f.env, &redeem_code);
    let offer_expiry = f.env.ledger().timestamp() + 7200;
    f.client
        .create_transfer_offer(&unit0, &redeem_hash, &offer_expiry);

    let safety_batch = f.hash_str("BATCH-PAUSE-SAFETY");
    let (safety_root, safety_units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &safety_batch,
        &safety_root,
        &12,
        &f.hash_str("SAFETY-META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let safety_unit = f.client.activate(
        &f.brand,
        &safety_batch,
        &safety_units[0].0,
        &safety_units[0].3,
        &safety_units[0].1,
        &f.alice,
    );

    f.client.set_paused(&true);
    assert_eq!(
        f.env.events().all(),
        [RegistryPaused {
            paused: true,
            admin: f.admin.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert!(f.client.get_config().unwrap().paused);

    let new_brand = Address::generate(&f.env);
    let new_domain = String::from_str(&f.env, "paused-brand.example");
    let paused_commit_batch = f.hash_str("BATCH-PAUSED-COMMIT");
    let paused_commit_meta = f.hash_str("PAUSED-META");
    let paused_offer_code = Bytes::from_slice(&f.env, b"PAUSED-CREATE-CODE");
    let paused_offer_hash = sha256_bytes(&f.env, &paused_offer_code);
    let paused_offer_expiry = f.env.ledger().timestamp() + 7200;
    let resolve_report = f.hash_str("PAUSED-RESOLVE-REPORT");

    assert_eq!(
        f.client.try_register_brand(&new_brand, &new_domain),
        Err(Ok(RegistryError::ContractPaused))
    );
    assert_eq!(
        f.client.try_commit_batch(
            &f.brand,
            &paused_commit_batch,
            &safety_root,
            &12,
            &paused_commit_meta,
            &1,
            &None,
            &None,
            &WarrantyTransferPolicy::Full,
        ),
        Err(Ok(RegistryError::ContractPaused))
    );
    assert_eq!(
        f.client.try_activate(
            &f.brand,
            &batch_id,
            &units[2].0,
            &units[2].3,
            &units[2].1,
            &f.alice,
        ),
        Err(Ok(RegistryError::ContractPaused))
    );
    assert_eq!(
        f.client
            .try_create_transfer_offer(&unit1, &paused_offer_hash, &paused_offer_expiry,),
        Err(Ok(RegistryError::ContractPaused))
    );
    assert_eq!(
        f.client.try_redeem_transfer(&unit0, &redeem_code, &f.bob),
        Err(Ok(RegistryError::ContractPaused))
    );
    assert_eq!(
        f.client.try_file_claim(&unit0, &f.service_center),
        Err(Ok(RegistryError::ContractPaused))
    );
    assert_eq!(
        f.client.try_resolve_claim(
            &unit0,
            &pending_claim,
            &ClaimOutcome::Repaired,
            &resolve_report,
        ),
        Err(Ok(RegistryError::ContractPaused))
    );
    assert_eq!(
        f.client.try_extend_warranty(&f.brand, &unit0, &1),
        Err(Ok(RegistryError::ContractPaused))
    );

    assert!(f.client.get_brand(&new_brand).is_none());
    assert!(f.client.get_batch(&f.brand, &paused_commit_batch).is_none());
    assert!(f.client.get_transfer_offer(&unit1).is_none());
    assert!(f.client.get_transfer_offer(&unit0).is_some());
    assert_eq!(f.client.get_unit(&unit0).unwrap().owner, f.alice);
    assert_eq!(f.client.get_unit(&unit0).unwrap().claims_used, 1);
    assert_eq!(
        f.client.get_unit(&unit0).unwrap().warranty_expiry,
        expiry_before
    );
    let inactive_unit = f.client.compute_unit_id(&f.brand, &batch_id, &units[2].0);
    assert!(f.client.get_unit(&inactive_unit).is_none());

    f.client.bump_unit_ttl(&unit0);
    f.client.bump_batch_ttl(&f.brand, &batch_id);
    f.client.freeze_batch(&f.brand, &batch_id);
    assert!(f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);
    f.client.unfreeze_batch(&f.brand, &batch_id);
    assert!(!f.client.get_batch(&f.brand, &batch_id).unwrap().frozen);
    let flag_reason = f.hash_str("PAUSED-FLAG");
    f.client.flag_unit(&safety_unit, &flag_reason);
    assert_eq!(
        f.client.get_unit(&safety_unit).unwrap().status,
        UnitStatus::Flagged
    );
    let recall_notice = f.hash_str("PAUSED-RECALL");
    f.client
        .recall_batch(&f.brand, &safety_batch, &1, &recall_notice);
    assert!(
        f.client
            .get_batch(&f.brand, &safety_batch)
            .unwrap()
            .recalled
    );
    let new_admin = Address::generate(&f.env);
    f.client.rotate_admin(&new_admin);
    assert_eq!(f.client.get_config().unwrap().admin, new_admin);

    f.client.set_paused(&false);
    assert_eq!(
        f.env.events().all(),
        [RegistryPaused {
            paused: false,
            admin: new_admin.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert!(!f.client.get_config().unwrap().paused);

    f.client.register_brand(&new_brand, &new_domain);
    assert!(f.client.get_brand(&new_brand).is_some());
    f.client.commit_batch(
        &f.brand,
        &paused_commit_batch,
        &safety_root,
        &12,
        &paused_commit_meta,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert!(f.client.get_batch(&f.brand, &paused_commit_batch).is_some());
    let activated = f.client.activate(
        &f.brand,
        &batch_id,
        &units[2].0,
        &units[2].3,
        &units[2].1,
        &f.alice,
    );
    assert!(f.client.get_unit(&activated).is_some());
    f.client
        .create_transfer_offer(&unit1, &paused_offer_hash, &paused_offer_expiry);
    assert!(f.client.get_transfer_offer(&unit1).is_some());
    f.client.redeem_transfer(&unit0, &redeem_code, &f.bob);
    assert_eq!(f.client.get_unit(&unit0).unwrap().owner, f.bob);
    f.client.resolve_claim(
        &unit0,
        &pending_claim,
        &ClaimOutcome::Repaired,
        &resolve_report,
    );
    assert_eq!(
        f.client.get_claim(&unit0, &pending_claim).unwrap().outcome,
        ClaimOutcome::Repaired
    );
    assert_eq!(f.client.file_claim(&unit0, &f.service_center), 2);
    assert_eq!(
        f.client.extend_warranty(&f.brand, &unit0, &1),
        expiry_before + SECONDS_PER_MONTH
    );
}

#[test]
fn test_set_paused_requires_registry_admin() {
    let f = TestFixture::setup();
    let args: Vec<soroban_sdk::Val> = (true,).into_val(&f.env);
    for unauthorized in [&f.brand, &f.alice] {
        f.env.mock_auths(&[MockAuth {
            address: unauthorized,
            invoke: &MockAuthInvoke {
                contract: &f.contract_id,
                fn_name: "set_paused",
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        assert!(f.client.try_set_paused(&true).is_err());
        assert!(!f.client.get_config().unwrap().paused);
    }
    f.env.mock_auths(&[MockAuth {
        address: &f.admin,
        invoke: &MockAuthInvoke {
            contract: &f.contract_id,
            fn_name: "set_paused",
            args,
            sub_invokes: &[],
        },
    }]);
    f.client.set_paused(&true);
    assert!(f.client.get_config().unwrap().paused);
}

#[test]
fn test_brand_action_proposal_expiration_blocks_approval() {
    use crate::types::{BrandAction, BrandAdminConfig, BRAND_ACTION_EXPIRY_SECS};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let new_center = Address::generate(&f.env);
    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.alice.clone()]),
            threshold: 2,
        },
    );

    let proposed_at = f.env.ledger().timestamp();
    let proposal_id = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::RegisterServiceCenter(new_center.clone()),
    );
    let proposal = f.client.get_brand_action(&f.brand, &proposal_id).unwrap();
    assert_eq!(proposal.expires_at, proposed_at + BRAND_ACTION_EXPIRY_SECS);
    assert!(!proposal.cancelled);
    assert!(!proposal.executed);

    f.env
        .ledger()
        .with_mut(|li| li.timestamp = proposal.expires_at + 1);
    assert_eq!(
        f.client
            .try_approve_brand_action(&f.alice, &f.brand, &proposal_id),
        Err(Ok(RegistryError::BrandActionExpired))
    );
    let proposal = f.client.get_brand_action(&f.brand, &proposal_id).unwrap();
    assert!(!proposal.executed);
    assert!(!f.client.is_service_center(&f.brand, &new_center));
}

#[test]
fn test_brand_action_cancellation_blocks_approval_and_emits_event() {
    use crate::{
        events::BrandActionCancelled,
        types::{BrandAction, BrandAdminConfig},
    };

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let new_center = Address::generate(&f.env);
    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.alice.clone()]),
            threshold: 2,
        },
    );
    let proposal_id = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::RegisterServiceCenter(new_center.clone()),
    );

    assert_eq!(
        f.client
            .try_cancel_brand_action(&f.alice, &f.brand, &proposal_id),
        Err(Ok(RegistryError::NotAuthorized))
    );
    f.client
        .cancel_brand_action(&f.brand, &f.brand, &proposal_id);
    assert_eq!(
        f.env.events().all(),
        [BrandActionCancelled {
            brand: f.brand.clone(),
            proposal_id,
            caller: f.brand.clone(),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert!(
        f.client
            .get_brand_action(&f.brand, &proposal_id)
            .unwrap()
            .cancelled
    );
    assert_eq!(
        f.client
            .try_approve_brand_action(&f.alice, &f.brand, &proposal_id),
        Err(Ok(RegistryError::BrandActionCancelled))
    );
    assert!(!f.client.is_service_center(&f.brand, &new_center));
}

#[test]
fn test_storage_fast_paths_and_budget() {
    use soroban_sdk::{Map, Symbol, TryFromVal, Val};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("FAST-PATH-BATCH");
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    f.env.cost_estimate().budget().reset_unlimited();
    let typed_batch = f.client.get_batch(&f.brand, &batch_id).unwrap();
    let typed_cpu = f.env.cost_estimate().budget().cpu_instruction_cost();
    f.env.as_contract(&f.contract_id, || {
        let value: Val = typed_batch.into_val(&f.env);
        let mut fields = Map::<Symbol, Val>::try_from_val(&f.env, &value).unwrap();
        let _ = fields.remove(Symbol::new(&f.env, "expires_at"));
        let _ = fields.remove(Symbol::new(&f.env, "status"));
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Batch(f.brand.clone(), batch_id.clone()), &fields);
    });
    f.env.cost_estimate().budget().reset_unlimited();
    let legacy_batch = f.client.get_batch(&f.brand, &batch_id).unwrap();
    let legacy_cpu = f.env.cost_estimate().budget().cpu_instruction_cost();
    assert_eq!(legacy_batch.expires_at, None);
    assert_eq!(legacy_batch.status, crate::types::BatchStatus::Active);
    // Budget assertion: typed deserialization skips constructing Map<Symbol, Val>,
    // probing six symbols, and re-encoding the entry before decoding it again.
    assert!(
        typed_cpu < legacy_cpu,
        "typed path {typed_cpu} should cost fewer CPU instructions than legacy path {legacy_cpu}"
    );

    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    f.env.cost_estimate().budget().reset_unlimited();
    let typed_unit = f.env.as_contract(&f.contract_id, || {
        crate::storage::get_unit(&f.env, &unit_id).unwrap()
    });
    let typed_unit_cpu = f.env.cost_estimate().budget().cpu_instruction_cost();
    f.env.as_contract(&f.contract_id, || {
        let value: Val = typed_unit.into_val(&f.env);
        let mut fields = Map::<Symbol, Val>::try_from_val(&f.env, &value).unwrap();
        let _ = fields.remove(Symbol::new(&f.env, "last_transferred_at"));
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Unit(unit_id.clone()), &fields);
    });
    f.env.cost_estimate().budget().reset_unlimited();
    let legacy_unit = f.env.as_contract(&f.contract_id, || {
        crate::storage::get_unit(&f.env, &unit_id).unwrap()
    });
    let legacy_unit_cpu = f.env.cost_estimate().budget().cpu_instruction_cost();
    assert_eq!(legacy_unit.last_transferred_at, 0);
    assert!(
        typed_unit_cpu < legacy_unit_cpu,
        "typed unit path {typed_unit_cpu} should cost fewer CPU instructions than legacy path {legacy_unit_cpu}"
    );
}

#[test]
fn test_upgrade_requires_registry_admin_and_emits_event() {
    let f = TestFixture::setup();
    let wasm_hash = f.env.deployer().upload_contract_wasm(Bytes::new(&f.env));

    f.env.set_auths(&[]);
    assert!(f.client.try_upgrade(&wasm_hash).is_err());

    f.env.mock_all_auths();
    f.client.upgrade(&wasm_hash);
    assert_eq!(
        f.env.events().all(),
        [ContractUpgraded {
            new_wasm_hash: wasm_hash,
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, f.admin);
}

#[test]
fn test_update_batch_metadata_cid_and_multisig_action() {
    use crate::types::{BrandAction, BrandAdminConfig};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("METADATA-BATCH");
    let (root, _) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let first_metadata = f.hash_str("ipfs-v1");
    f.client
        .update_batch_metadata_cid(&f.brand, &batch_id, &Some(first_metadata.clone()));
    assert_eq!(
        f.env.events().all(),
        [BatchMetadataUpdated {
            brand: f.brand.clone(),
            batch_id: batch_id.clone(),
            metadata_cid: Some(first_metadata.clone()),
        }
        .to_xdr(&f.env, &f.contract_id)]
    );
    assert_eq!(
        f.client.get_batch_metadata_cid(&f.brand, &batch_id),
        Some(first_metadata.clone())
    );

    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.bob.clone()]),
            threshold: 2,
        },
    );
    let second_metadata = f.hash_str("ipfs-v2");
    assert_eq!(
        f.client
            .try_update_batch_metadata_cid(&f.brand, &batch_id, &Some(second_metadata.clone())),
        Err(Ok(RegistryError::NotAuthorized))
    );

    let proposal_id = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::UpdateBatchMetadata(batch_id.clone(), Some(second_metadata.clone())),
    );
    assert_eq!(
        f.client.get_batch_metadata_cid(&f.brand, &batch_id),
        Some(first_metadata)
    );
    assert!(f
        .client
        .approve_brand_action(&f.bob, &f.brand, &proposal_id));
    assert_eq!(
        f.client.get_batch_metadata_cid(&f.brand, &batch_id),
        Some(second_metadata)
    );
    assert!(
        f.client
            .get_brand_action(&f.brand, &proposal_id)
            .unwrap()
            .executed
    );
}

#[test]
fn test_custody_checkpoint_authorization_and_ordering() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("CUSTODY-ORDER");
    let (root, _) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    assert_eq!(
        f.client
            .try_record_batch_checkpoint(&f.bob, &f.brand, &batch_id, &1, &root, &root,),
        Err(Ok(RegistryError::NotAuthorized))
    );

    f.client.register_custody_actor(&f.brand, &f.bob);
    assert!(f.client.is_custody_actor(&f.brand, &f.bob));

    let location = f.hash_str("PORT-LAGOS");
    let telemetry = f.hash_str("TEMP-4C");
    assert_eq!(
        f.client
            .record_batch_checkpoint(&f.bob, &f.brand, &batch_id, &1, &location, &telemetry,),
        0
    );
    assert_eq!(
        f.env.events().all(),
        [CustodyCheckpointRecorded {
            brand: f.brand.clone(),
            batch_id: batch_id.clone(),
            actor: f.bob.clone(),
            sequence: 0,
            checkpoint_type: 1,
            location_hash: location.clone(),
            telemetry_hash: telemetry.clone(),
            recorded_at: 1_700_000_000,
        }
        .to_xdr(&f.env, &f.contract_id)]
    );

    f.env.ledger().with_mut(|li| li.timestamp += 60);
    assert_eq!(
        f.client
            .record_batch_checkpoint(&f.bob, &f.brand, &batch_id, &2, &root, &root,),
        1
    );
    assert_eq!(f.client.get_batch_checkpoint_count(&f.brand, &batch_id), 2);
    assert_eq!(
        f.client.get_batch_checkpoints(&f.brand, &batch_id),
        Vec::from_array(
            &f.env,
            [
                CustodyCheckpoint {
                    actor: f.bob.clone(),
                    checkpoint_type: 1,
                    location_hash: location.clone(),
                    telemetry_hash: telemetry.clone(),
                    recorded_at: 1_700_000_000,
                },
                CustodyCheckpoint {
                    actor: f.bob.clone(),
                    checkpoint_type: 2,
                    location_hash: root.clone(),
                    telemetry_hash: root,
                    recorded_at: 1_700_000_060,
                },
            ]
        )
    );

    f.client.revoke_custody_actor(&f.brand, &f.bob);
    assert!(!f.client.is_custody_actor(&f.brand, &f.bob));
    assert_eq!(
        f.client
            .try_record_batch_checkpoint(&f.bob, &f.brand, &batch_id, &3, &location, &location,),
        Err(Ok(RegistryError::NotAuthorized))
    );
}

#[test]
fn test_custody_checkpoint_rejects_expired_and_recalled_batches() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let (root, _) = f.build_sample_batch(1);
    let expiry = 1_700_010_000;

    let expired_batch = f.hash_str("CUSTODY-EXPIRED");
    f.client.commit_batch(
        &f.brand,
        &expired_batch,
        &root,
        &12,
        &root,
        &1,
        &Some(expiry),
        &None,
        &WarrantyTransferPolicy::Full,
    );
    f.client.register_custody_actor(&f.brand, &f.bob);
    f.env.ledger().with_mut(|li| li.timestamp = expiry + 1);
    assert_eq!(
        f.client
            .try_record_batch_checkpoint(&f.bob, &f.brand, &expired_batch, &1, &root, &root,),
        Err(Ok(RegistryError::BatchExpired))
    );

    f.env.ledger().with_mut(|li| li.timestamp = 1_700_000_000);
    let recalled_batch = f.hash_str("CUSTODY-RECALLED");
    f.client.commit_batch(
        &f.brand,
        &recalled_batch,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    f.client.recall_batch(&f.brand, &recalled_batch, &1, &root);
    assert_eq!(
        f.client
            .try_record_batch_checkpoint(&f.bob, &f.brand, &recalled_batch, &1, &root, &root,),
        Err(Ok(RegistryError::BatchRecalled))
    );
}

fn generate_p256_keypair(env: &Env, seed_byte: u8) -> (SigningKey, BytesN<65>) {
    let mut secret_bytes = [seed_byte; 32];
    secret_bytes[0] = seed_byte.wrapping_add(1);
    let signing_key = SigningKey::from_bytes((&secret_bytes).into()).unwrap();
    let encoded = signing_key.verifying_key().to_encoded_point(false);
    let mut pubkey_arr = [0u8; 65];
    pubkey_arr.copy_from_slice(encoded.as_bytes());
    (signing_key, BytesN::from_array(env, &pubkey_arr))
}

fn sign_hardware_challenge(
    env: &Env,
    signing_key: &SigningKey,
    unit_id: &BytesN<32>,
    owner: &Address,
    tap_counter: u32,
) -> BytesN<64> {
    let digest = crate::merkle::compute_hardware_challenge_digest(env, unit_id, owner, tap_counter);
    let signature: Signature = signing_key.sign_prehash(&digest.to_array()).unwrap();
    let normalized = signature.normalize_s().unwrap_or(signature);
    let mut signature_bytes = [0u8; 64];
    signature_bytes.copy_from_slice(&normalized.to_bytes());
    BytesN::from_array(env, &signature_bytes)
}

#[test]
fn test_hardware_attestation_activation_binds_chip_key_and_counter() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("HARDWARE-ACTIVATION");
    let (root, units) = f.build_sample_batch(2);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &2,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let (serial_hash, secret, _, proof) = &units[0];
    let unit_id = f.client.compute_unit_id(&f.brand, &batch_id, serial_hash);

    let digest = crate::merkle::compute_hardware_challenge_digest(&f.env, &unit_id, &f.alice, 7);
    let owner_xdr = f.alice.clone().to_xdr(&f.env);
    let owner_xdr_bytes: std::vec::Vec<u8> = owner_xdr.iter().collect();
    let mut expected_payload = std::vec::Vec::new();
    expected_payload.extend_from_slice(&unit_id.to_array());
    expected_payload.extend_from_slice(&owner_xdr_bytes);
    expected_payload.extend_from_slice(&7u32.to_be_bytes());
    let expected_digest = Sha256::digest(&expected_payload);
    assert_eq!(digest.to_array().as_slice(), &expected_digest[..]);

    let (signing_key, chip_pubkey) = generate_p256_keypair(&f.env, 21);
    let signature = sign_hardware_challenge(&f.env, &signing_key, &unit_id, &f.alice, 7);

    let activated = f.client.activate_with_attestation(
        &f.brand,
        &batch_id,
        serial_hash,
        proof,
        secret,
        &f.alice,
        &chip_pubkey,
        &7,
        &signature,
    );
    assert_eq!(activated, unit_id);

    let view = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(view.hardware_pubkey, Some(chip_pubkey));
    assert_eq!(view.last_tap_counter, 7);
}

#[test]
fn test_hardware_attestation_rejects_wrong_key_and_invalid_pubkey() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("HARDWARE-REJECT");
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let (serial_hash, secret, _, proof) = &units[0];
    let unit_id = f.client.compute_unit_id(&f.brand, &batch_id, serial_hash);
    let (_, chip_pubkey) = generate_p256_keypair(&f.env, 25);
    let (wrong_key, _) = generate_p256_keypair(&f.env, 26);
    let wrong_signature = sign_hardware_challenge(&f.env, &wrong_key, &unit_id, &f.alice, 1);

    assert!(f
        .client
        .try_activate_with_attestation(
            &f.brand,
            &batch_id,
            serial_hash,
            proof,
            secret,
            &f.alice,
            &chip_pubkey,
            &1,
            &wrong_signature,
        )
        .is_err());
    assert!(f.client.get_unit(&unit_id).is_none());

    let invalid_pubkey = BytesN::from_array(&f.env, &[0x02u8; 65]);
    assert_eq!(
        f.client.try_activate_with_attestation(
            &f.brand,
            &batch_id,
            serial_hash,
            proof,
            secret,
            &f.alice,
            &invalid_pubkey,
            &1,
            &wrong_signature,
        ),
        Err(Ok(RegistryError::InvalidHardwareAttestation))
    );
    assert!(f.client.get_unit(&unit_id).is_none());
}

#[test]
fn test_hardware_tap_rejects_replay_and_advances_counter() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("HARDWARE-TAPS");
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let (serial_hash, secret, _, proof) = &units[0];
    let unit_id = f.client.compute_unit_id(&f.brand, &batch_id, serial_hash);
    let (signing_key, chip_pubkey) = generate_p256_keypair(&f.env, 29);
    let activation_signature = sign_hardware_challenge(&f.env, &signing_key, &unit_id, &f.alice, 3);
    f.client.activate_with_attestation(
        &f.brand,
        &batch_id,
        serial_hash,
        proof,
        secret,
        &f.alice,
        &chip_pubkey,
        &3,
        &activation_signature,
    );

    assert_eq!(
        f.client
            .try_record_hardware_tap(&f.alice, &unit_id, &3, &activation_signature),
        Err(Ok(RegistryError::HardwareCounterReplay))
    );
    assert_eq!(
        f.client
            .try_record_hardware_tap(&f.alice, &unit_id, &2, &activation_signature),
        Err(Ok(RegistryError::HardwareCounterReplay))
    );

    let signature_4 = sign_hardware_challenge(&f.env, &signing_key, &unit_id, &f.alice, 4);
    f.client
        .record_hardware_tap(&f.alice, &unit_id, &4, &signature_4);
    assert_eq!(f.client.get_unit(&unit_id).unwrap().last_tap_counter, 4);

    assert_eq!(
        f.client
            .try_record_hardware_tap(&f.alice, &unit_id, &4, &signature_4),
        Err(Ok(RegistryError::HardwareCounterReplay))
    );

    let (wrong_key, _) = generate_p256_keypair(&f.env, 31);
    let wrong_signature = sign_hardware_challenge(&f.env, &wrong_key, &unit_id, &f.alice, 5);
    assert!(f
        .client
        .try_record_hardware_tap(&f.alice, &unit_id, &5, &wrong_signature)
        .is_err());
    assert_eq!(f.client.get_unit(&unit_id).unwrap().last_tap_counter, 4);

    let signature_5 = sign_hardware_challenge(&f.env, &signing_key, &unit_id, &f.alice, 5);
    assert_eq!(
        f.client
            .try_record_hardware_tap(&f.bob, &unit_id, &5, &signature_5),
        Err(Ok(RegistryError::NotAuthorized))
    );
}

#[test]
fn test_hardware_attestation_normalizes_legacy_unit_storage() {
    use soroban_sdk::{Map, Symbol, TryFromVal, Val};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("HARDWARE-LEGACY");
    let (root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &root,
        &12,
        &root,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );

    f.env.as_contract(&f.contract_id, || {
        let unit = crate::storage::get_unit(&f.env, &unit_id).unwrap();
        let value: Val = unit.into_val(&f.env);
        let mut fields = Map::<Symbol, Val>::try_from_val(&f.env, &value).unwrap();
        fields.remove(Symbol::new(&f.env, "hardware_pubkey"));
        fields.remove(Symbol::new(&f.env, "last_tap_counter"));
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Unit(unit_id.clone()), &fields);
    });

    let view = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(view.hardware_pubkey, None);
    assert_eq!(view.last_tap_counter, 0);

    let (signing_key, _) = generate_p256_keypair(&f.env, 33);
    let signature = sign_hardware_challenge(&f.env, &signing_key, &unit_id, &f.alice, 1);
    assert_eq!(
        f.client
            .try_record_hardware_tap(&f.alice, &unit_id, &1, &signature),
        Err(Ok(RegistryError::InvalidHardwareAttestation))
    );
}

fn set_mock_auths_for(
    env: &Env,
    contract_id: &Address,
    fn_name: &str,
    args: Vec<soroban_sdk::Val>,
    signers: &[&Address],
) {
    let invoke = MockAuthInvoke {
        contract: contract_id,
        fn_name,
        args,
        sub_invokes: &[],
    };
    let auths: std::vec::Vec<MockAuth<'_>> = signers
        .iter()
        .map(|address| MockAuth {
            address,
            invoke: &invoke,
        })
        .collect();
    env.mock_auths(&auths);
}

#[test]
fn test_strict_auth_init() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let attacker = Address::generate(&env);
    let contract_id = env.register(VeritagRegistry, ());
    let client = VeritagRegistryClient::new(&env, &contract_id);
    let args: Vec<soroban_sdk::Val> = (admin.clone(),).into_val(&env);

    set_mock_auths_for(&env, &contract_id, "init", args.clone(), &[&attacker]);
    assert!(client.try_init(&admin).is_err());
    assert!(client.get_config().is_none());

    set_mock_auths_for(&env, &contract_id, "init", args, &[&admin]);
    client.init(&admin);
    assert_eq!(client.get_config().unwrap().admin, admin);
}

#[test]
fn test_strict_auth_registry_admin_controls() {
    let f = TestFixture::setup();
    let attacker = Address::generate(&f.env);

    let set_claims_args: Vec<soroban_sdk::Val> = (4u32,).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "set_max_claims_per_unit",
        set_claims_args.clone(),
        &[&attacker],
    );
    assert!(f.client.try_set_max_claims_per_unit(&4).is_err());
    assert_eq!(
        f.client.get_config().unwrap().max_claims_per_unit,
        DEFAULT_MAX_CLAIMS_PER_UNIT
    );
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "set_max_claims_per_unit",
        set_claims_args,
        &[&f.admin],
    );
    f.client.set_max_claims_per_unit(&4);
    assert_eq!(f.client.get_config().unwrap().max_claims_per_unit, 4);

    let new_admin = Address::generate(&f.env);
    let rotate_args: Vec<soroban_sdk::Val> = (new_admin.clone(),).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "rotate_admin",
        rotate_args.clone(),
        &[&f.admin],
    );
    assert!(f.client.try_rotate_admin(&new_admin).is_err());
    assert_eq!(f.client.get_config().unwrap().admin, f.admin);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "rotate_admin",
        rotate_args.clone(),
        &[&new_admin],
    );
    assert!(f.client.try_rotate_admin(&new_admin).is_err());
    assert_eq!(f.client.get_config().unwrap().admin, f.admin);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "rotate_admin",
        rotate_args,
        &[&f.admin, &new_admin],
    );
    f.client.rotate_admin(&new_admin);
    assert_eq!(f.client.get_config().unwrap().admin, new_admin);
}

#[test]
fn test_strict_auth_brand_profile_entrypoints() {
    use crate::types::BrandAdminConfig;

    let f = TestFixture::setup();
    let attacker = Address::generate(&f.env);
    let domain = String::from_str(&f.env, "strict-auth.example");

    let register_args: Vec<soroban_sdk::Val> = (f.brand.clone(), domain.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "register_brand",
        register_args.clone(),
        &[&attacker],
    );
    assert!(f.client.try_register_brand(&f.brand, &domain).is_err());
    assert!(f.client.get_brand(&f.brand).is_none());
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "register_brand",
        register_args,
        &[&f.brand],
    );
    f.client.register_brand(&f.brand, &domain);
    assert!(!f.client.get_brand(&f.brand).unwrap().verified);

    let verify_args: Vec<soroban_sdk::Val> = (f.brand.clone(),).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "verify_brand",
        verify_args.clone(),
        &[&f.brand],
    );
    assert!(f.client.try_verify_brand(&f.brand).is_err());
    assert!(!f.client.get_brand(&f.brand).unwrap().verified);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "verify_brand",
        verify_args,
        &[&f.admin],
    );
    f.client.verify_brand(&f.brand);
    assert!(f.client.get_brand(&f.brand).unwrap().verified);

    let new_admin = Address::generate(&f.env);
    let rotate_args: Vec<soroban_sdk::Val> = (f.brand.clone(), new_admin.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "rotate_brand_admin",
        rotate_args.clone(),
        &[&f.brand],
    );
    assert!(f
        .client
        .try_rotate_brand_admin(&f.brand, &new_admin)
        .is_err());
    assert_eq!(f.client.get_brand(&f.brand).unwrap().admin, f.brand);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "rotate_brand_admin",
        rotate_args.clone(),
        &[&new_admin],
    );
    assert!(f
        .client
        .try_rotate_brand_admin(&f.brand, &new_admin)
        .is_err());
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "rotate_brand_admin",
        rotate_args,
        &[&f.brand, &new_admin],
    );
    f.client.rotate_brand_admin(&f.brand, &new_admin);
    assert_eq!(f.client.get_brand(&f.brand).unwrap().admin, new_admin);

    let config = BrandAdminConfig {
        admins: Vec::from_array(&f.env, [new_admin.clone()]),
        threshold: 1,
    };
    let configure_args: Vec<soroban_sdk::Val> = (f.brand.clone(), config.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "configure_brand_admins",
        configure_args.clone(),
        &[&f.brand],
    );
    assert!(f
        .client
        .try_configure_brand_admins(&f.brand, &config)
        .is_err());
    assert_eq!(f.client.get_brand(&f.brand).unwrap().admin, new_admin);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "configure_brand_admins",
        configure_args,
        &[&new_admin],
    );
    f.client.configure_brand_admins(&f.brand, &config);
    assert_eq!(f.client.get_brand_admin_config(&f.brand), Some(config));
}

#[test]
fn test_strict_auth_governance_entrypoints() {
    use crate::types::{BrandAction, BrandAdminConfig};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let new_center = Address::generate(&f.env);
    f.client.configure_brand_admins(
        &f.brand,
        &BrandAdminConfig {
            admins: Vec::from_array(&f.env, [f.brand.clone(), f.bob.clone()]),
            threshold: 2,
        },
    );

    let action = BrandAction::RegisterServiceCenter(new_center.clone());
    let propose_args: Vec<soroban_sdk::Val> =
        (f.brand.clone(), f.brand.clone(), action.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "propose_brand_action",
        propose_args.clone(),
        &[&f.alice],
    );
    assert!(f
        .client
        .try_propose_brand_action(&f.brand, &f.brand, &action)
        .is_err());
    assert_eq!(f.client.get_brand_action(&f.brand, &0), None);

    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "propose_brand_action",
        propose_args,
        &[&f.brand],
    );
    let proposal_id = f.client.propose_brand_action(&f.brand, &f.brand, &action);
    assert_eq!(proposal_id, 0);
    let proposal = f.client.get_brand_action(&f.brand, &proposal_id).unwrap();
    assert!(!proposal.executed);
    assert_eq!(proposal.approvals.len(), 1);

    let approve_args: Vec<soroban_sdk::Val> =
        (f.bob.clone(), f.brand.clone(), proposal_id).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "approve_brand_action",
        approve_args.clone(),
        &[&f.brand],
    );
    assert!(f
        .client
        .try_approve_brand_action(&f.bob, &f.brand, &proposal_id)
        .is_err());
    assert!(
        !f.client
            .get_brand_action(&f.brand, &proposal_id)
            .unwrap()
            .executed
    );
    assert!(!f.client.is_service_center(&f.brand, &new_center));

    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "approve_brand_action",
        approve_args,
        &[&f.bob],
    );
    assert!(f
        .client
        .approve_brand_action(&f.bob, &f.brand, &proposal_id));
    assert!(f.client.is_service_center(&f.brand, &new_center));
}

#[test]
fn test_strict_auth_service_center_entrypoints() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let new_center = Address::generate(&f.env);
    let attacker = Address::generate(&f.env);

    let register_args: Vec<soroban_sdk::Val> =
        (f.brand.clone(), new_center.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "register_service_center",
        register_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_register_service_center(&f.brand, &new_center)
        .is_err());
    assert!(!f.client.is_service_center(&f.brand, &new_center));
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "register_service_center",
        register_args,
        &[&f.brand],
    );
    f.client.register_service_center(&f.brand, &new_center);
    assert!(f.client.is_service_center(&f.brand, &new_center));

    let tier_args: Vec<soroban_sdk::Val> =
        (f.brand.clone(), f.service_center.clone(), 2u32).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "update_service_center_tier",
        tier_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_update_service_center_tier(&f.brand, &f.service_center, &2)
        .is_err());
    assert_eq!(
        f.client
            .get_service_center(&f.brand, &f.service_center)
            .unwrap()
            .tier,
        3
    );
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "update_service_center_tier",
        tier_args,
        &[&f.brand],
    );
    f.client
        .update_service_center_tier(&f.brand, &f.service_center, &2);
    assert_eq!(
        f.client
            .get_service_center(&f.brand, &f.service_center)
            .unwrap()
            .tier,
        2
    );

    let revoke_args: Vec<soroban_sdk::Val> =
        (f.brand.clone(), f.service_center.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "revoke_service_center",
        revoke_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_revoke_service_center(&f.brand, &f.service_center)
        .is_err());
    assert!(f.client.is_service_center(&f.brand, &f.service_center));
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "revoke_service_center",
        revoke_args,
        &[&f.brand],
    );
    f.client.revoke_service_center(&f.brand, &f.service_center);
    assert!(!f.client.is_service_center(&f.brand, &f.service_center));
}

#[test]
fn test_strict_auth_batch_and_transfer_entrypoints() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let attacker = Address::generate(&f.env);
    let batch_id = f.hash_str("STRICT-AUTH-BATCH");
    let meta_hash = f.hash_str("STRICT-AUTH-META");
    let (merkle_root, units) = f.build_sample_batch(1);

    let commit_args: Vec<Val> = (
        f.brand.clone(),
        batch_id.clone(),
        merkle_root.clone(),
        12u32,
        meta_hash.clone(),
        1u64,
        None::<u64>,
        None::<BytesN<32>>,
        WarrantyTransferPolicy::Full,
    )
        .into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "commit_batch",
        commit_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_commit_batch(
            &f.brand,
            &batch_id,
            &merkle_root,
            &12,
            &meta_hash,
            &1,
            &None,
            &None,
            &WarrantyTransferPolicy::Full,
        )
        .is_err());
    assert!(f.client.get_batch(&f.brand, &batch_id).is_none());
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "commit_batch",
        commit_args,
        &[&f.brand],
    );
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &meta_hash,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    assert!(f.client.get_batch(&f.brand, &batch_id).is_some());

    let limit_args: Vec<Val> = (f.brand.clone(), batch_id.clone(), Some(2u32)).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "set_max_transfers",
        limit_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_set_max_transfers(&f.brand, &batch_id, &Some(2))
        .is_err());
    assert_eq!(
        f.client
            .get_batch(&f.brand, &batch_id)
            .unwrap()
            .max_transfers,
        None
    );
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "set_max_transfers",
        limit_args,
        &[&f.brand],
    );
    f.client.set_max_transfers(&f.brand, &batch_id, &Some(2));
    assert_eq!(
        f.client
            .get_batch(&f.brand, &batch_id)
            .unwrap()
            .max_transfers,
        Some(2)
    );

    let (ref serial_hash, ref secret, _, ref proof) = units[0];
    let activate_args: Vec<Val> = (
        f.brand.clone(),
        batch_id.clone(),
        serial_hash.clone(),
        proof.clone(),
        secret.clone(),
        f.alice.clone(),
    )
        .into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "activate",
        activate_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_activate(&f.brand, &batch_id, serial_hash, proof, secret, &f.alice)
        .is_err());
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "activate",
        activate_args,
        &[&f.alice],
    );
    let unit_id = f
        .client
        .activate(&f.brand, &batch_id, serial_hash, proof, secret, &f.alice);

    let transfer_code = Bytes::from_slice(&f.env, b"STRICT-AUTH-TRANSFER");
    let code_hash = sha256_bytes(&f.env, &transfer_code);
    let expires_at = f.env.ledger().timestamp() + 3600;
    let offer_args: Vec<Val> = (unit_id.clone(), code_hash.clone(), expires_at).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "create_transfer_offer",
        offer_args,
        &[&f.alice],
    );
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &expires_at);

    let redeem_args: Vec<Val> =
        (unit_id.clone(), transfer_code.clone(), f.bob.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "redeem_transfer",
        redeem_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_redeem_transfer(&unit_id, &transfer_code, &f.bob)
        .is_err());
    assert_eq!(f.client.get_unit(&unit_id).unwrap().owner, f.alice);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "redeem_transfer",
        redeem_args,
        &[&f.bob],
    );
    f.client.redeem_transfer(&unit_id, &transfer_code, &f.bob);
    assert_eq!(f.client.get_unit(&unit_id).unwrap().owner, f.bob);

    f.env
        .ledger()
        .with_mut(|li| li.timestamp += TRANSFER_COOLDOWN_SECONDS);
    let cancel_offer_code = Bytes::from_slice(&f.env, b"STRICT-CANCEL-OFFER");
    let cancel_offer_hash = sha256_bytes(&f.env, &cancel_offer_code);
    let cancel_expires_at = f.env.ledger().timestamp() + 3600;
    let create_cancel_offer_args: Vec<Val> = (
        unit_id.clone(),
        cancel_offer_hash.clone(),
        cancel_expires_at,
    )
        .into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "create_transfer_offer",
        create_cancel_offer_args,
        &[&f.bob],
    );
    f.client
        .create_transfer_offer(&unit_id, &cancel_offer_hash, &cancel_expires_at);

    let cancel_args: Vec<Val> = (unit_id.clone(),).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "cancel_transfer_offer",
        cancel_args.clone(),
        &[&attacker],
    );
    assert!(f.client.try_cancel_transfer_offer(&unit_id).is_err());
    assert!(f.client.get_transfer_offer(&unit_id).is_some());
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "cancel_transfer_offer",
        cancel_args,
        &[&f.bob],
    );
    f.client.cancel_transfer_offer(&unit_id);
    assert!(f.client.get_transfer_offer(&unit_id).is_none());
}

#[test]
fn test_strict_auth_unit_lifecycle_and_safety_entrypoints() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let attacker = Address::generate(&f.env);
    let batch_id = f.hash_str("STRICT-LIFECYCLE-BATCH");
    let meta_hash = f.hash_str("STRICT-LIFECYCLE-META");
    let (merkle_root, units) = f.build_sample_batch(4);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &12,
        &meta_hash,
        &4,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let u0 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    let u1 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[1].0,
        &units[1].3,
        &units[1].1,
        &f.alice,
    );
    let u2 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[2].0,
        &units[2].3,
        &units[2].1,
        &f.alice,
    );
    let u3 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[3].0,
        &units[3].3,
        &units[3].1,
        &f.alice,
    );

    let cert_hash = f.hash_str("RETIRE-CERT");
    let attacker_retire_args: Vec<Val> =
        (attacker.clone(), u0.clone(), 1u32, cert_hash.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "retire_unit",
        attacker_retire_args,
        &[&attacker],
    );
    assert!(f
        .client
        .try_retire_unit(&attacker, &u0, &1, &cert_hash)
        .is_err());
    assert_eq!(f.client.get_unit(&u0).unwrap().status, UnitStatus::Active);

    let owner_retire_args: Vec<Val> =
        (f.alice.clone(), u0.clone(), 1u32, cert_hash.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "retire_unit",
        owner_retire_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_retire_unit(&f.alice, &u0, &1, &cert_hash)
        .is_err());
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "retire_unit",
        owner_retire_args,
        &[&f.alice],
    );
    f.client.retire_unit(&f.alice, &u0, &1, &cert_hash);
    assert_eq!(f.client.get_unit(&u0).unwrap().status, UnitStatus::Retired);

    let brand_retire_args: Vec<Val> =
        (f.brand.clone(), u1.clone(), 2u32, cert_hash.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "retire_unit",
        brand_retire_args,
        &[&f.brand],
    );
    f.client.retire_unit(&f.brand, &u1, &2, &cert_hash);
    assert_eq!(f.client.get_unit(&u1).unwrap().status, UnitStatus::Retired);

    let flag_reason = f.hash_str("STRICT-FLAG-REASON");
    let flag_args: Vec<Val> = (u2.clone(), flag_reason.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "flag_unit",
        flag_args.clone(),
        &[&attacker],
    );
    assert!(f.client.try_flag_unit(&u2, &flag_reason).is_err());
    assert_eq!(f.client.get_unit(&u2).unwrap().status, UnitStatus::Active);
    set_mock_auths_for(&f.env, &f.contract_id, "flag_unit", flag_args, &[&f.brand]);
    f.client.flag_unit(&u2, &flag_reason);
    assert_eq!(f.client.get_unit(&u2).unwrap().status, UnitStatus::Flagged);

    let file_claim_args: Vec<Val> = (u3.clone(), f.service_center.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "file_claim",
        file_claim_args.clone(),
        &[&f.bob],
    );
    assert!(f.client.try_file_claim(&u3, &f.service_center).is_err());
    assert_eq!(f.client.get_unit(&u3).unwrap().claims_used, 0);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "file_claim",
        file_claim_args,
        &[&f.alice],
    );
    let claim_id = f.client.file_claim(&u3, &f.service_center);
    assert_eq!(claim_id, 1);

    let report_hash = f.hash_str("STRICT-CLAIM-REPORT");
    let resolve_args: Vec<Val> = (
        u3.clone(),
        claim_id,
        ClaimOutcome::Approved,
        report_hash.clone(),
    )
        .into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "resolve_claim",
        resolve_args.clone(),
        &[&f.alice],
    );
    assert!(f
        .client
        .try_resolve_claim(&u3, &claim_id, &ClaimOutcome::Approved, &report_hash)
        .is_err());
    assert_eq!(
        f.client.get_claim(&u3, &claim_id).unwrap().outcome,
        ClaimOutcome::Pending
    );
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "resolve_claim",
        resolve_args,
        &[&f.service_center],
    );
    f.client
        .resolve_claim(&u3, &claim_id, &ClaimOutcome::Approved, &report_hash);
    assert_eq!(
        f.client.get_claim(&u3, &claim_id).unwrap().outcome,
        ClaimOutcome::Approved
    );

    let notice_hash = f.hash_str("STRICT-RECALL-NOTICE");
    let recall_args: Vec<Val> =
        (f.brand.clone(), batch_id.clone(), 2u32, notice_hash.clone()).into_val(&f.env);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "recall_batch",
        recall_args.clone(),
        &[&attacker],
    );
    assert!(f
        .client
        .try_recall_batch(&f.brand, &batch_id, &2, &notice_hash)
        .is_err());
    assert!(!f.client.get_batch(&f.brand, &batch_id).unwrap().recalled);
    set_mock_auths_for(
        &f.env,
        &f.contract_id,
        "recall_batch",
        recall_args,
        &[&f.brand],
    );
    f.client.recall_batch(&f.brand, &batch_id, &2, &notice_hash);
    let recalled = f.client.get_batch(&f.brand, &batch_id).unwrap();
    assert!(recalled.recalled);
    let recall_info = f.client.get_batch_recall_info(&f.brand, &batch_id).unwrap();
    assert_eq!(recall_info.severity, 2);
    assert_eq!(recall_info.notice_hash, notice_hash);
}

#[test]
fn test_set_max_transfers_cap_disable_and_uncap() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("TRANSFER-CAP-BATCH");
    let (merkle_root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &24,
        &f.hash_str("TRANSFER-CAP-META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );

    f.client.set_max_transfers(&f.brand, &batch_id, &Some(0));
    let disabled_code_hash = f.hash_str("TRANSFER-CAP-DISABLED");
    let now = f.env.ledger().timestamp();
    assert_eq!(
        f.client
            .try_create_transfer_offer(&unit_id, &disabled_code_hash, &(now + 3600)),
        Err(Ok(RegistryError::TransferLimitReached))
    );

    f.client.set_max_transfers(&f.brand, &batch_id, &Some(1));
    resale_unit(&f, &unit_id, "TRANSFER-CAP-RESALE-1", &f.bob);
    assert_eq!(f.client.get_unit(&unit_id).unwrap().transfer_count, 1);

    f.env
        .ledger()
        .with_mut(|li| li.timestamp += TRANSFER_COOLDOWN_SECONDS);
    let over_cap_hash = f.hash_str("TRANSFER-CAP-OVER");
    assert_eq!(
        f.client.try_create_transfer_offer(
            &unit_id,
            &over_cap_hash,
            &(f.env.ledger().timestamp() + 3600)
        ),
        Err(Ok(RegistryError::TransferLimitReached))
    );

    f.client.set_max_transfers(&f.brand, &batch_id, &None);
    let code = Bytes::from_slice(&f.env, b"TRANSFER-CAP-UNCAPPED");
    let code_hash = sha256_bytes(&f.env, &code);
    let now = f.env.ledger().timestamp();
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &(now + 3600));
    f.client.redeem_transfer(&unit_id, &code, &f.alice);
    assert_eq!(f.client.get_unit(&unit_id).unwrap().transfer_count, 2);

    // A cap lowered after an offer is created is still enforced on redemption.
    f.env
        .ledger()
        .with_mut(|li| li.timestamp += TRANSFER_COOLDOWN_SECONDS);
    let lowered_code = Bytes::from_slice(&f.env, b"TRANSFER-CAP-LOWERED");
    let lowered_hash = sha256_bytes(&f.env, &lowered_code);
    let now = f.env.ledger().timestamp();
    f.client
        .create_transfer_offer(&unit_id, &lowered_hash, &(now + 3600));
    f.client.set_max_transfers(&f.brand, &batch_id, &Some(2));
    assert_eq!(
        f.client
            .try_redeem_transfer(&unit_id, &lowered_code, &f.bob),
        Err(Ok(RegistryError::TransferLimitReached))
    );
    f.client.set_max_transfers(&f.brand, &batch_id, &Some(3));
    f.client.redeem_transfer(&unit_id, &lowered_code, &f.bob);
    assert_eq!(f.client.get_unit(&unit_id).unwrap().transfer_count, 3);
}

#[test]
fn test_transfer_cooldown_enforced_at_boundary() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let batch_id = f.hash_str("COOLDOWN-BATCH");
    let (merkle_root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &24,
        &f.hash_str("COOLDOWN-META"),
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    resale_unit(&f, &unit_id, "COOLDOWN-FIRST-RESALE", &f.bob);
    let last_transferred_at = f.env.ledger().timestamp();
    let code_hash = f.hash_str("COOLDOWN-OFFER");

    assert_eq!(
        f.client
            .try_create_transfer_offer(&unit_id, &code_hash, &(last_transferred_at + 60_000)),
        Err(Ok(RegistryError::TransferCooldownActive))
    );

    f.env.ledger().with_mut(|li| {
        li.timestamp = last_transferred_at + TRANSFER_COOLDOWN_SECONDS - 1;
    });
    assert_eq!(
        f.client.try_create_transfer_offer(
            &unit_id,
            &code_hash,
            &(f.env.ledger().timestamp() + 3600)
        ),
        Err(Ok(RegistryError::TransferCooldownActive))
    );

    f.env.ledger().with_mut(|li| {
        li.timestamp = last_transferred_at + TRANSFER_COOLDOWN_SECONDS;
    });
    let boundary = f.env.ledger().timestamp();
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &(boundary + 3600));
    assert!(f.client.get_transfer_offer(&unit_id).is_some());
}

#[test]
fn test_service_center_tier_enforcement_and_revocation() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let tier1 = Address::generate(&f.env);
    let tier2 = Address::generate(&f.env);
    let tier3 = Address::generate(&f.env);
    let revoked = Address::generate(&f.env);

    for center in [&tier1, &tier2, &tier3, &revoked] {
        f.client.register_service_center(&f.brand, center);
    }
    f.client.update_service_center_tier(&f.brand, &tier1, &1);
    f.client.update_service_center_tier(&f.brand, &tier2, &2);
    f.client.update_service_center_tier(&f.brand, &tier3, &3);

    let batch_id = f.hash_str("SERVICE-TIER-BATCH");
    let (merkle_root, units) = f.build_sample_batch(5);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &24,
        &f.hash_str("SERVICE-TIER-META"),
        &5,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );
    let unit0 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[0].0,
        &units[0].3,
        &units[0].1,
        &f.alice,
    );
    let unit1 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[1].0,
        &units[1].3,
        &units[1].1,
        &f.alice,
    );
    let unit2 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[2].0,
        &units[2].3,
        &units[2].1,
        &f.alice,
    );
    let unit3 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[3].0,
        &units[3].3,
        &units[3].1,
        &f.alice,
    );
    let unit4 = f.client.activate(
        &f.brand,
        &batch_id,
        &units[4].0,
        &units[4].3,
        &units[4].1,
        &f.alice,
    );

    let report = f.hash_str("SERVICE-TIER-REPORT");
    let claim0 = f.client.file_claim(&unit0, &tier1);
    assert_eq!(
        f.client
            .try_resolve_claim(&unit0, &claim0, &ClaimOutcome::Repaired, &report),
        Err(Ok(RegistryError::ServiceCenterNotAuthorized))
    );
    assert_eq!(
        f.client
            .try_resolve_claim(&unit0, &claim0, &ClaimOutcome::Replaced, &report),
        Err(Ok(RegistryError::ServiceCenterNotAuthorized))
    );
    f.client
        .resolve_claim(&unit0, &claim0, &ClaimOutcome::Approved, &report);

    let claim1 = f.client.file_claim(&unit1, &tier2);
    assert_eq!(
        f.client
            .try_resolve_claim(&unit1, &claim1, &ClaimOutcome::Replaced, &report),
        Err(Ok(RegistryError::ServiceCenterNotAuthorized))
    );
    f.client
        .resolve_claim(&unit1, &claim1, &ClaimOutcome::Repaired, &report);

    let claim2 = f.client.file_claim(&unit2, &tier3);
    f.client
        .resolve_claim(&unit2, &claim2, &ClaimOutcome::Replaced, &report);
    assert_eq!(
        f.client.get_unit(&unit2).unwrap().status,
        UnitStatus::Retired
    );

    let claim3 = f.client.file_claim(&unit3, &revoked);
    f.client.revoke_service_center(&f.brand, &revoked);
    assert!(!f.client.is_service_center(&f.brand, &revoked));
    assert_eq!(
        f.client
            .try_resolve_claim(&unit3, &claim3, &ClaimOutcome::Approved, &report),
        Err(Ok(RegistryError::ServiceCenterNotAuthorized))
    );

    assert_eq!(
        f.client.try_file_claim(&unit4, &revoked),
        Err(Ok(RegistryError::ServiceCenterNotAuthorized))
    );
    f.client.update_service_center_tier(&f.brand, &revoked, &3);
    assert!(!f.client.is_service_center(&f.brand, &revoked));
    assert_eq!(
        f.client.try_file_claim(&unit4, &revoked),
        Err(Ok(RegistryError::ServiceCenterNotAuthorized))
    );
}

#[test]
fn test_recall_severity_bounds_and_recall_info() {
    let f = TestFixture::setup();
    f.setup_verified_brand();
    let (merkle_root, _) = f.build_sample_batch(1);
    let meta_hash = f.hash_str("RECALL-SEVERITY-META");
    let batch_ids = [
        f.hash_str("RECALL-SEVERITY-1"),
        f.hash_str("RECALL-SEVERITY-2"),
        f.hash_str("RECALL-SEVERITY-3"),
    ];
    for batch_id in &batch_ids {
        f.client.commit_batch(
            &f.brand,
            batch_id,
            &merkle_root,
            &12,
            &meta_hash,
            &1,
            &None,
            &None,
            &WarrantyTransferPolicy::Full,
        );
    }
    let notice_hash = f.hash_str("RECALL-SEVERITY-NOTICE");

    for invalid_severity in [0u32, 4] {
        assert_eq!(
            f.client
                .try_recall_batch(&f.brand, &batch_ids[0], &invalid_severity, &notice_hash),
            Err(Ok(RegistryError::InvalidInput))
        );
    }
    assert!(
        !f.client
            .get_batch(&f.brand, &batch_ids[0])
            .unwrap()
            .recalled
    );
    assert!(f
        .client
        .get_batch_recall_info(&f.brand, &batch_ids[0])
        .is_none());

    for (index, severity) in [1u32, 2, 3].into_iter().enumerate() {
        let batch_id = &batch_ids[index];
        f.client
            .recall_batch(&f.brand, batch_id, &severity, &notice_hash);
        let batch = f.client.get_batch(&f.brand, batch_id).unwrap();
        assert!(batch.recalled);
        assert_eq!(batch.status, BatchStatus::Recalled);
        let info = f.client.get_batch_recall_info(&f.brand, batch_id).unwrap();
        assert_eq!(info.severity, severity);
        assert_eq!(info.notice_hash, notice_hash);
        assert_eq!(info.recalled_at, f.env.ledger().timestamp());
    }
}

#[test]
fn test_admin_generation_invalidates_stale_multisig_proposal() {
    use crate::types::{BrandAction, BrandAdminConfig};

    let f = TestFixture::setup();
    f.setup_verified_brand();
    let admins = BrandAdminConfig {
        admins: Vec::from_array(&f.env, [f.brand.clone(), f.bob.clone()]),
        threshold: 2,
    };
    f.client.configure_brand_admins(&f.brand, &admins);
    assert_eq!(f.client.get_brand(&f.brand).unwrap().admin_generation, 1);

    let stale_center = Address::generate(&f.env);
    let stale_proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::RegisterServiceCenter(stale_center.clone()),
    );
    assert_eq!(stale_proposal, 0);

    let config_proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::ConfigureAdmins(admins.clone()),
    );
    assert_eq!(config_proposal, 1);
    assert!(f
        .client
        .approve_brand_action(&f.bob, &f.brand, &config_proposal));
    assert_eq!(f.client.get_brand(&f.brand).unwrap().admin_generation, 2);
    assert!(
        f.client
            .get_brand_action(&f.brand, &config_proposal)
            .unwrap()
            .executed
    );

    assert_eq!(
        f.client
            .try_approve_brand_action(&f.bob, &f.brand, &stale_proposal),
        Err(Ok(RegistryError::NotAuthorized))
    );
    assert!(
        !f.client
            .get_brand_action(&f.brand, &stale_proposal)
            .unwrap()
            .executed
    );
    assert!(!f.client.is_service_center(&f.brand, &stale_center));

    let fresh_center = Address::generate(&f.env);
    let fresh_proposal = f.client.propose_brand_action(
        &f.brand,
        &f.brand,
        &BrandAction::RegisterServiceCenter(fresh_center.clone()),
    );
    assert!(f
        .client
        .approve_brand_action(&f.bob, &f.brand, &fresh_proposal));
    assert!(f.client.is_service_center(&f.brand, &fresh_center));
}

const PASSKEY_ACCOUNT_WASM: &[u8] =
    include_bytes!("../../../target/wasm32v1-none/release/passkey_account.wasm");

struct TestPasskeyWallet {
    address: Address,
    credential_id: Bytes,
    signing_key: SigningKey,
}

fn sign_passkey_payload(
    env: &Env,
    wallet: &TestPasskeyWallet,
    signature_payload: &[u8; 32],
    account_nonce: u64,
) -> AccountSignature {
    let mut challenge_input = [0u8; 40];
    challenge_input[..32].copy_from_slice(signature_payload);
    challenge_input[32..].copy_from_slice(&account_nonce.to_be_bytes());
    let challenge: [u8; 32] = Sha256::digest(challenge_input).into();
    let b64_challenge = passkey_account::encode_base64url_32(&challenge);
    let challenge_str = core::str::from_utf8(&b64_challenge).unwrap();
    let client_json_str = std::format!(
        r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://veritag.stellar.org","crossOrigin":false}}"#,
        challenge_str
    );

    let mut auth_data = [0u8; 37];
    let rp_hash = Sha256::digest(b"veritag.stellar.org");
    auth_data[..32].copy_from_slice(&rp_hash);
    auth_data[32] = 0x05;
    auth_data[33..37].copy_from_slice(&((account_nonce + 1) as u32).to_be_bytes());

    let client_data_hash = Sha256::digest(client_json_str.as_bytes());
    let mut signed_bytes = std::vec::Vec::with_capacity(69);
    signed_bytes.extend_from_slice(&auth_data);
    signed_bytes.extend_from_slice(&client_data_hash);
    let message_digest = Sha256::digest(&signed_bytes);

    let sig: Signature = wallet.signing_key.sign_prehash(&message_digest).unwrap();
    let sig_normalized = sig.normalize_s().unwrap_or(sig);
    let sig_bytes = sig_normalized.to_bytes();
    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(&sig_bytes);

    AccountSignature::WebAuthn(WebAuthnCredential {
        credential_id: wallet.credential_id.clone(),
        authenticator_data: Bytes::from_slice(env, &auth_data),
        client_data_json: Bytes::from_slice(env, client_json_str.as_bytes()),
        signature: BytesN::from_array(env, &sig_arr),
    })
}

fn build_passkey_auth_entry(
    env: &Env,
    registry_id: &Address,
    fn_name: &str,
    args: Vec<Val>,
    wallet: &TestPasskeyWallet,
    account_nonce: u64,
    host_nonce: i64,
) -> SorobanAuthorizationEntry {
    let wallet_sc: ScAddress = wallet.address.clone().into();
    let invocation = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: registry_id.clone().into(),
            function_name: ScSymbol::try_from(fn_name).unwrap(),
            args: args.into(),
        }),
        sub_invocations: std::vec::Vec::new().try_into().unwrap(),
    };
    let expiration = env.ledger().sequence() + 1_000;
    let network_id = soroban_sdk::xdr::Hash(env.ledger().network_id().to_array());
    let preimage = HashIdPreimage::SorobanAuthorizationWithAddress(
        HashIdPreimageSorobanAuthorizationWithAddress {
            network_id,
            nonce: host_nonce,
            signature_expiration_ledger: expiration,
            address: wallet_sc.clone(),
            invocation: invocation.clone(),
        },
    );
    let payload: [u8; 32] = Sha256::digest(preimage.to_xdr(Limits::none()).unwrap()).into();
    let signature = sign_passkey_payload(env, wallet, &payload, account_nonce);
    let signature_val: Val = signature.into_val(env);
    let signature_sc = ScVal::try_from_val(env, &signature_val).unwrap();

    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressV2(SorobanAddressCredentials {
            address: wallet_sc,
            nonce: host_nonce,
            signature_expiration_ledger: expiration,
            signature: signature_sc,
        }),
        root_invocation: invocation,
    }
}

fn passkey_nonce(env: &Env, wallet: &Address) -> u64 {
    env.as_contract(wallet, || {
        env.storage()
            .instance()
            .get(&passkey_account::DataKey::Nonce)
            .unwrap_or(0)
    })
}

#[test]
fn test_account_factory_passkey_webauthn_authorizes_registry_lifecycle() {
    let f = TestFixture::setup();
    f.setup_verified_brand();

    let batch_id = f.hash_str("E2E-WEBAUTHN-BATCH");
    let meta_hash = f.hash_str("E2E-WEBAUTHN-META");
    let (merkle_root, units) = f.build_sample_batch(1);
    f.client.commit_batch(
        &f.brand,
        &batch_id,
        &merkle_root,
        &24,
        &meta_hash,
        &1,
        &None,
        &None,
        &WarrantyTransferPolicy::Full,
    );

    let wasm_hash = f.env.deployer().upload_contract_wasm(PASSKEY_ACCOUNT_WASM);
    let factory_id = f
        .env
        .register(AccountFactoryContract, (f.admin.clone(), wasm_hash));
    let factory = AccountFactoryContractClient::new(&f.env, &factory_id);

    let (signing_key_a, public_key_a) = generate_p256_keypair(&f.env, 41);
    let (signing_key_b, public_key_b) = generate_p256_keypair(&f.env, 73);
    let credential_id_a = Bytes::from_slice(&f.env, b"e2e-passkey-alice");
    let credential_id_b = Bytes::from_slice(&f.env, b"e2e-passkey-bob");
    let salt_a = BytesN::from_array(&f.env, &[0x41; 32]);
    let salt_b = BytesN::from_array(&f.env, &[0x73; 32]);

    let wallet_a_address = factory.deploy(&salt_a, &credential_id_a, &public_key_a, &None);
    let wallet_b_address = factory.deploy(&salt_b, &credential_id_b, &public_key_b, &None);
    assert_eq!(wallet_a_address, factory.get_address(&salt_a));
    assert_eq!(wallet_b_address, factory.get_address(&salt_b));
    assert_ne!(wallet_a_address, wallet_b_address);

    let wallet_a = TestPasskeyWallet {
        address: wallet_a_address.clone(),
        credential_id: credential_id_a,
        signing_key: signing_key_a,
    };
    let wallet_b = TestPasskeyWallet {
        address: wallet_b_address.clone(),
        credential_id: credential_id_b,
        signing_key: signing_key_b,
    };

    let (ref serial_hash, ref secret, _, ref proof) = units[0];
    let activate_args: Vec<Val> = (
        f.brand.clone(),
        batch_id.clone(),
        serial_hash.clone(),
        proof.clone(),
        secret.clone(),
        wallet_a.address.clone(),
    )
        .into_val(&f.env);
    let activate_auth = build_passkey_auth_entry(
        &f.env,
        &f.contract_id,
        "activate",
        activate_args,
        &wallet_a,
        0,
        1,
    );
    f.env.set_auths(&[activate_auth]);
    let unit_id = f.client.activate(
        &f.brand,
        &batch_id,
        serial_hash,
        proof,
        secret,
        &wallet_a.address,
    );
    assert_eq!(f.client.get_unit(&unit_id).unwrap().owner, wallet_a.address);
    assert_eq!(passkey_nonce(&f.env, &wallet_a.address), 1);

    let transfer_code = Bytes::from_slice(&f.env, b"E2E-WEBAUTHN-TRANSFER-CODE");
    let code_hash = sha256_bytes(&f.env, &transfer_code);
    let expires_at = f.env.ledger().timestamp() + 3600;
    let offer_args: Vec<Val> = (unit_id.clone(), code_hash.clone(), expires_at).into_val(&f.env);
    let offer_auth = build_passkey_auth_entry(
        &f.env,
        &f.contract_id,
        "create_transfer_offer",
        offer_args,
        &wallet_a,
        1,
        2,
    );
    f.env.set_auths(&[offer_auth]);
    f.client
        .create_transfer_offer(&unit_id, &code_hash, &expires_at);
    assert!(f.client.get_transfer_offer(&unit_id).is_some());
    assert_eq!(passkey_nonce(&f.env, &wallet_a.address), 2);

    let redeem_args: Vec<Val> = (
        unit_id.clone(),
        transfer_code.clone(),
        wallet_b.address.clone(),
    )
        .into_val(&f.env);
    let redeem_auth = build_passkey_auth_entry(
        &f.env,
        &f.contract_id,
        "redeem_transfer",
        redeem_args,
        &wallet_b,
        0,
        3,
    );
    f.env.set_auths(&[redeem_auth]);
    f.client
        .redeem_transfer(&unit_id, &transfer_code, &wallet_b.address);
    let transferred = f.client.get_unit(&unit_id).unwrap();
    assert_eq!(transferred.owner, wallet_b.address);
    assert_eq!(transferred.transfer_count, 1);
    assert_eq!(passkey_nonce(&f.env, &wallet_b.address), 1);
}
