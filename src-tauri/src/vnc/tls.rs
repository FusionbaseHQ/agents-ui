//! TLS transport wrapper for direct TLS VNC (`vncs://`) and VeNCrypt X.509
//! upgrades (Security Type 19 subtypes 260/261/262).
//!
//! Uses `rustls` (AWS-LC provider) with standard WebPKI root CAs first, falling
//! back to explicit SHA-256 certificate fingerprint pinning (TOFU) for
//! self-signed VNC servers (TigerVNC, Proxmox, lab hosts, etc.).

use std::net::IpAddr;
use std::sync::{Arc, Mutex};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::{ClientConfig, DigitallySignedStruct, Error as RustlsError, RootCertStore, SignatureScheme};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use crate::vnc::crypto::{constant_time_eq_ascii_ignore_case, sha256_colon_hex};

#[derive(Debug, Clone)]
pub struct TlsPeerInfo {
    pub fingerprint_sha256: String,
    #[allow(dead_code)]
    pub verified_by_ca: bool,
}

#[derive(Debug)]
pub enum TlsConnectError {
    UntrustedCertificate {
        fingerprint_sha256: String,
        reason: String,
    },
    Failed(String),
}

#[derive(Debug, Clone)]
struct CapturedCertState {
    fingerprint_sha256: String,
    verified_by_ca: bool,
    untrusted_reason: Option<String>,
}

#[derive(Debug)]
struct TofuServerCertVerifier {
    webpki: Arc<WebPkiServerVerifier>,
    trusted_fingerprint: Option<String>,
    captured: Arc<Mutex<Option<CapturedCertState>>>,
}

impl ServerCertVerifier for TofuServerCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let fingerprint = sha256_colon_hex(end_entity.as_ref());

        match self
            .webpki
            .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
        {
            Ok(verified) => {
                if let Ok(mut slot) = self.captured.lock() {
                    *slot = Some(CapturedCertState {
                        fingerprint_sha256: fingerprint,
                        verified_by_ca: true,
                        untrusted_reason: None,
                    });
                }
                Ok(verified)
            }
            Err(err) => {
                let reason = err.to_string();
                let pinned_match = self
                    .trusted_fingerprint
                    .as_deref()
                    .is_some_and(|expected| constant_time_eq_ascii_ignore_case(expected, &fingerprint));

                if pinned_match {
                    if let Ok(mut slot) = self.captured.lock() {
                        *slot = Some(CapturedCertState {
                            fingerprint_sha256: fingerprint,
                            verified_by_ca: false,
                            untrusted_reason: None,
                        });
                    }
                    return Ok(ServerCertVerified::assertion());
                }

                if let Ok(mut slot) = self.captured.lock() {
                    *slot = Some(CapturedCertState {
                        fingerprint_sha256: fingerprint,
                        verified_by_ca: false,
                        untrusted_reason: Some(reason),
                    });
                }
                Err(err)
            }
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        self.webpki.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        self.webpki.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}

fn server_name_for_host(host: &str) -> Result<ServerName<'static>, String> {
    let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return Ok(ServerName::IpAddress(ip.into()));
    }
    ServerName::try_from(trimmed.to_string())
        .map_err(|_| format!("invalid TLS server name: {host}"))
}

/// Upgrade an existing async stream (TCP or SSH `-W` pipe) to TLS.
pub async fn wrap_tls<S>(
    stream: S,
    host: &str,
    trusted_fingerprint: Option<String>,
) -> Result<(TlsStream<S>, TlsPeerInfo), TlsConnectError>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    let webpki = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
        .build()
        .map_err(|e| TlsConnectError::Failed(format!("TLS verifier init failed: {e}")))?;

    let captured = Arc::new(Mutex::new(None));
    let verifier = Arc::new(TofuServerCertVerifier {
        webpki,
        trusted_fingerprint,
        captured: captured.clone(),
    });

    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| TlsConnectError::Failed(format!("TLS protocol init failed: {e}")))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();

    let server_name = server_name_for_host(host).map_err(TlsConnectError::Failed)?;
    let connector = TlsConnector::from(Arc::new(config));

    match connector.connect(server_name, stream).await {
        Ok(tls_stream) => {
            let info = captured
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .map(|c| TlsPeerInfo {
                    fingerprint_sha256: c.fingerprint_sha256,
                    verified_by_ca: c.verified_by_ca,
                })
                .unwrap_or(TlsPeerInfo {
                    fingerprint_sha256: String::new(),
                    verified_by_ca: false,
                });
            Ok((tls_stream, info))
        }
        Err(err) => {
            if let Some(cert_state) = captured.lock().ok().and_then(|g| g.clone()) {
                if let Some(reason) = cert_state.untrusted_reason {
                    return Err(TlsConnectError::UntrustedCertificate {
                        fingerprint_sha256: cert_state.fingerprint_sha256,
                        reason,
                    });
                }
            }
            Err(TlsConnectError::Failed(format!("TLS handshake failed: {err}")))
        }
    }
}
