use super::*;
use soroban_sdk::{crypto::Hash, testutils::Address as _, IntoVal, Symbol, Val, Vec};

const PASSKEY_ACCOUNT_WASM: &[u8] =
    include_bytes!("../../../target/wasm32v1-none/release/passkey_account.wasm");

#[test]
fn test_deterministic_address_prediction_and_deployment() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let wasm_hash = env.deployer().upload_contract_wasm(PASSKEY_ACCOUNT_WASM);
    let factory_id = env.register(AccountFactoryContract, (admin.clone(), wasm_hash.clone()));
    let client = AccountFactoryContractClient::new(&env, &factory_id);

    assert_eq!(client.get_admin(), Some(admin));
    assert_eq!(client.get_wasm_hash(), Some(wasm_hash));

    let salt_a = BytesN::from_array(&env, &[0xaa; 32]);
    let salt_b = BytesN::from_array(&env, &[0xbb; 32]);

    let predicted_a = client.get_address(&salt_a);
    let predicted_b = client.get_address(&salt_b);
    assert_ne!(predicted_a, predicted_b);
    assert!(!client.is_deployed(&salt_a));

    let cred_id = Bytes::from_slice(&env, b"cred-factory-01");
    let mut pubkey_arr = [0x11u8; 65];
    pubkey_arr[0] = 0x04;
    let pubkey = BytesN::from_array(&env, &pubkey_arr);

    let deployed_a = client.deploy(&salt_a, &cred_id, &pubkey, &None);
    assert_eq!(deployed_a, predicted_a);
    assert!(client.is_deployed(&salt_a));

    // Idempotent re-deploy returns the same address without failing
    let deployed_again = client.deploy(&salt_a, &cred_id, &pubkey, &None);
    assert_eq!(deployed_again, predicted_a);
}

#[test]
fn test_deploy_rejects_invalid_public_key_prefixes() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let wasm_hash = env.deployer().upload_contract_wasm(PASSKEY_ACCOUNT_WASM);
    let factory_id = env.register(AccountFactoryContract, (admin, wasm_hash));
    let client = AccountFactoryContractClient::new(&env, &factory_id);
    let credential_id = Bytes::from_slice(&env, b"cred-invalid-key");

    for (index, prefix) in [0x00u8, 0x02, 0x03, 0x05].into_iter().enumerate() {
        let mut public_key_bytes = [prefix; 65];
        public_key_bytes[0] = prefix;
        let public_key = BytesN::from_array(&env, &public_key_bytes);
        let salt = BytesN::from_array(&env, &[index as u8 + 1; 32]);

        assert_eq!(
            client.try_deploy(&salt, &credential_id, &public_key, &None),
            Err(Ok(FactoryError::InvalidPublicKey))
        );
        assert!(!client.is_deployed(&salt));
    }
}

#[test]
fn test_deploy_with_recovery_and_check_auth_on_deployed_wallet() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let recovery = Address::generate(&env);
    let wasm_hash = env.deployer().upload_contract_wasm(PASSKEY_ACCOUNT_WASM);
    let factory_id = env.register(AccountFactoryContract, (admin, wasm_hash));
    let client = AccountFactoryContractClient::new(&env, &factory_id);

    let mut public_key_bytes = [0x23u8; 65];
    public_key_bytes[0] = 0x04;
    let public_key = BytesN::from_array(&env, &public_key_bytes);
    let credential_id = Bytes::from_slice(&env, b"cred-factory-recovery");
    let salt = BytesN::from_array(&env, &[0x33; 32]);

    let deployed = client.deploy(&salt, &credential_id, &public_key, &Some(recovery.clone()));
    assert_eq!(deployed, client.get_address(&salt));
    assert!(client.is_deployed(&salt));

    let stored_recovery: Option<Address> = env.invoke_contract(
        &deployed,
        &Symbol::new(&env, "get_recovery_signer"),
        Vec::new(&env),
    );
    assert_eq!(stored_recovery, Some(recovery));

    env.mock_all_auths();
    let payload: Hash<32> = env.crypto().sha256(&Bytes::from_slice(
        &env,
        b"factory-deployed-wallet-check-auth",
    ));
    let recovery_symbol: Val = Symbol::new(&env, "Recovery").into_val(&env);
    let signature: Val = Vec::from_array(&env, [recovery_symbol]).into_val(&env);
    let contexts = Vec::new(&env);
    assert_eq!(
        env.try_invoke_contract_check_auth::<soroban_sdk::InvokeError>(
            &deployed,
            &payload.into(),
            signature,
            &contexts,
        ),
        Ok(())
    );

    let nonce: u64 =
        env.invoke_contract(&deployed, &Symbol::new(&env, "get_nonce"), Vec::new(&env));
    assert_eq!(nonce, 1);
}
