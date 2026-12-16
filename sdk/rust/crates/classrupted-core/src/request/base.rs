//! The RFC 9421 signature base (CRP-SIG-044).

use super::uri::{parse_normal_uri, NormalUri};
use super::{trim_js, Request, RequestError};
use alloc::string::String;
use alloc::vec::Vec;

/// The value of one covered component, or `None` if it cannot be resolved.
fn component_value(req: &Request<'_>, uri: &NormalUri<'_>, id: &str) -> Option<String> {
    match id {
        "@method" => (!req.method.is_empty()).then(|| req.method.to_uppercase()),
        "@target-uri" => Some(String::from(req.target_uri)),
        "@authority" => Some(String::from(uri.authority)),
        "@scheme" => Some(String::from(uri.scheme)),
        "@path" => Some(String::from(uri.path)),
        "@query" => Some(match uri.query {
            Some(q) if !q.is_empty() => {
                let mut s = String::from("?");
                s.push_str(q);
                s
            }
            _ => String::from("?"),
        }),
        "@request-target" => {
            let mut s = String::from(uri.path);
            if let Some(q) = uri.query.filter(|q| !q.is_empty()) {
                s.push('?');
                s.push_str(q);
            }
            Some(s)
        }
        _ if id.starts_with('@') => None,
        _ if id != id.to_lowercase() => None,
        _ => req.header(id).map(|v| String::from(trim_js(v))),
    }
}

/// Builds the signature base for `covered` components and the `@signature-params` value
/// `params_tail` (everything after `label=` in `Signature-Input`):
///
/// ```text
/// "<component>": <value>\n ... "@signature-params": <params_tail>
/// ```
///
/// Fails (`FEDERATION_REQUEST_SIGNATURE_INVALID`, no reason) for an empty list, an empty,
/// repeated or `@signature-params` component, an unknown `@` component, a header component with
/// an upper-case name or no (or an ambiguous) header, an empty method, or a target URI outside
/// the supported subset (see the [module docs](crate::request)).
///
/// ```
/// use classrupted_core::request::{build_signature_base, Request};
/// let headers = [("Content-Type", "application/json")];
/// let req = Request::new("post", "https://example.com/foo?x=1").headers(&headers);
/// let base = build_signature_base(&req, &["@method", "@path", "content-type"], "(...)").unwrap();
/// assert_eq!(
///     base,
///     "\"@method\": POST\n\"@path\": /foo\n\"content-type\": application/json\n\"@signature-params\": (...)"
/// );
/// ```
pub fn build_signature_base<S: AsRef<str>>(
    req: &Request<'_>,
    covered: &[S],
    params_tail: &str,
) -> Result<String, RequestError> {
    let fail = RequestError::invalid(None);
    if covered.is_empty() {
        return Err(fail);
    }
    // The canonical implementation parses the target first; an unusable target poisons every
    // component, including `@method`.
    let uri = parse_normal_uri(req.target_uri).ok_or(fail)?;
    let mut seen: Vec<&str> = Vec::new();
    let mut out = String::new();
    for comp in covered {
        let comp = comp.as_ref();
        if comp.is_empty() || comp == "@signature-params" || seen.contains(&comp) {
            return Err(fail);
        }
        seen.push(comp);
        let value = component_value(req, &uri, comp).ok_or(fail)?;
        out.push('"');
        out.push_str(comp);
        out.push_str("\": ");
        out.push_str(&value);
        out.push('\n');
    }
    out.push_str("\"@signature-params\": ");
    out.push_str(params_tail);
    Ok(out)
}
