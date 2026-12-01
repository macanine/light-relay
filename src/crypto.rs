use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
use anyhow::{anyhow, ensure, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use sha2::Sha256;
use subtle::ConstantTimeEq;

pub(crate) struct Crypto {
    cipher: Aes256Gcm,
    pepper: [u8; 32],
}

impl Crypto {
    pub fn new(secret: &str) -> Result<Self> {
        let key = URL_SAFE_NO_PAD
            .decode(secret.trim())
            .map_err(|_| anyhow!("RELAY_SECRET must be unpadded URL-safe Base64"))?;
        ensure!(key.len() == 32, "RELAY_SECRET must decode to 32 bytes");
        let mut derive =
            <Hmac<Sha256> as Mac>::new_from_slice(&key).expect("HMAC accepts any key length");
        derive.update(b"light-relay hmac v1");
        let pepper = derive.finalize().into_bytes().into();
        let cipher =
            Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow!("invalid encryption key"))?;
        Ok(Self { cipher, pepper })
    }

    pub fn seal(&self, value: &str) -> Result<String> {
        let mut nonce = [0; 12];
        OsRng.fill_bytes(&mut nonce);
        let ciphertext = self
            .cipher
            .encrypt(Nonce::from_slice(&nonce), value.as_bytes())
            .map_err(|_| anyhow!("credential encryption failed"))?;
        let mut bytes = Vec::with_capacity(nonce.len() + ciphertext.len());
        bytes.extend_from_slice(&nonce);
        bytes.extend_from_slice(&ciphertext);
        Ok(format!("v1.{}", URL_SAFE_NO_PAD.encode(bytes)))
    }

    pub fn open(&self, value: &str) -> Result<String> {
        let encoded = value
            .strip_prefix("v1.")
            .ok_or_else(|| anyhow!("unknown credential encryption version"))?;
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| anyhow!("invalid stored credential"))?;
        ensure!(bytes.len() >= 28, "invalid stored credential");
        let (nonce, ciphertext) = bytes.split_at(12);
        let plaintext = self
            .cipher
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .map_err(|_| anyhow!("credential decryption failed"))?;
        String::from_utf8(plaintext).map_err(|_| anyhow!("credential is not valid UTF-8"))
    }

    pub fn digest(&self, value: &str) -> String {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&self.pepper)
            .expect("HMAC accepts any key length");
        mac.update(value.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    pub fn issue_key(&self) -> String {
        let mut bytes = [0; 32];
        OsRng.fill_bytes(&mut bytes);
        format!("lr_{}", URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn matches(&self, left: &str, right: &str) -> bool {
        bool::from(left.as_bytes().ct_eq(right.as_bytes()))
    }
}
