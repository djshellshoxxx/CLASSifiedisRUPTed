//! The conservative target-URI subset (KD-14): `http`/`https` URIs already in WHATWG normal form.
//!
//! The canonical implementation parses the target with the WHATWG `URL` class and reads derived
//! components from it. Re-implementing that parser (IDNA, IPv4/IPv6 forms, percent-encode sets,
//! dot-segment removal, backslash handling, ...) would be a large attack surface for no gain, so
//! this module accepts exactly the strings for which `serialize(parse(s)) == s` holds *by
//! construction*: for those the derived components are plain substrings of the input and cannot
//! differ from what the WHATWG parser yields. Everything else is rejected (fail closed).

/// Components of a normal-form URI, borrowed from the input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NormalUri<'a> {
    /// `http` or `https`.
    pub scheme: &'a str,
    /// `host` or `host:port` (the WHATWG `host` attribute).
    pub authority: &'a str,
    /// Path, starting with `/`.
    pub path: &'a str,
    /// Query without the leading `?`; `None` if there is no `?`, `Some("")` for a bare `?`.
    pub query: Option<&'a str>,
}

fn is_unreserved_or_sub_delim(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'-' | b'.'
                | b'_'
                | b'~'
                | b'!'
                | b'$'
                | b'&'
                | b'('
                | b')'
                | b'*'
                | b'+'
                | b','
                | b';'
                | b'='
                | b':'
                | b'@'
        )
}

/// Checks `s` (a path or a query) for characters the URL parser leaves untouched. `allow_quote`
/// permits `'` (untouched in a path, percent-encoded in the query of a special URL).
fn plain_chars(s: &str, extra: &[u8], allow_quote: bool) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    while let Some(&c) = b.get(i) {
        if c == b'%' {
            let h1 = b.get(i + 1).copied().is_some_and(|x| x.is_ascii_hexdigit());
            let h2 = b.get(i + 2).copied().is_some_and(|x| x.is_ascii_hexdigit());
            if !(h1 && h2) {
                return false;
            }
            i += 3;
            continue;
        }
        let ok = is_unreserved_or_sub_delim(c) || extra.contains(&c) || (allow_quote && c == b'\'');
        if !ok {
            return false;
        }
        i += 1;
    }
    true
}

fn is_dot_segment(segment: &str) -> bool {
    matches!(
        segment.to_ascii_lowercase().as_str(),
        "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
    )
}

/// Lower-case ASCII reg-name host, or a canonical dotted-quad IPv4. Rejects anything the URL
/// parser could rewrite: upper case, IDNA (`xn--`, non-ASCII), empty labels, a trailing dot,
/// numeric/hex last labels that are not a canonical IPv4.
fn host_is_normal(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    let labels: alloc::vec::Vec<&str> = host.split('.').collect();
    if labels.iter().any(|l| l.is_empty()) {
        return false;
    }
    for l in &labels {
        if !l
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return false;
        }
        if l.starts_with("xn--") {
            return false;
        }
    }
    let Some(last) = labels.last() else {
        return false;
    };
    if last.starts_with("0x") {
        return false;
    }
    if last.bytes().all(|b| b.is_ascii_digit()) {
        // Parsed as IPv4: only the canonical dotted quad round-trips.
        return labels.len() == 4
            && labels.iter().all(|l| {
                l.len() <= 3
                    && (l.len() == 1 || !l.starts_with('0'))
                    && l.parse::<u16>().is_ok_and(|n| n <= 255)
            });
    }
    // A numeric non-final label is fine (`1.example`); the host is a domain.
    true
}

fn port_is_normal(port: &str, default_port: &str) -> bool {
    !port.is_empty()
        && port.len() <= 5
        && port.bytes().all(|b| b.is_ascii_digit())
        && (port == "0" || !port.starts_with('0'))
        && port != default_port
        && port.parse::<u32>().is_ok_and(|n| n <= 65535)
}

/// Parses `s` if it is a normal-form `http`/`https` URI (see the module docs).
pub(crate) fn parse_normal_uri(s: &str) -> Option<NormalUri<'_>> {
    let (scheme, rest, default_port) = match s.strip_prefix("https://") {
        Some(r) => ("https", r, "443"),
        None => ("http", s.strip_prefix("http://")?, "80"),
    };
    let slash = rest.find('/')?;
    let authority = rest.get(..slash)?;
    let tail = rest.get(slash..)?;
    let (host, port) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if !host_is_normal(host) || port.is_some_and(|p| !port_is_normal(p, default_port)) {
        return None;
    }
    let (path, query) = match tail.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (tail, None),
    };
    if !plain_chars(path, b"/", true) || path.split('/').any(is_dot_segment) {
        return None;
    }
    if let Some(q) = query {
        if !plain_chars(q, b"/?", false) {
            return None;
        }
    }
    Some(NormalUri {
        scheme,
        authority,
        path,
        query,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_normal_forms() {
        for ok in [
            "https://example.com/foo?param=Value&Pet=dog",
            "http://a.b-c.example:8080/x/y%2Fz?",
            "https://127.0.0.1/",
            "https://relay-a.example/fed/v1/inbox",
            "https://a/",
        ] {
            assert!(parse_normal_uri(ok).is_some(), "{ok}");
        }
    }

    #[test]
    fn rejects_everything_the_url_parser_would_rewrite() {
        for bad in [
            "https://EXAMPLE.com/",
            "HTTPS://example.com/",
            "https://example.com",
            "https://example.com?x",
            "https://u@example.com/",
            "https://example.com:443/",
            "https://example.com:080/",
            "https://example.com:/",
            "https://example.com:70000/",
            "https://example.com/a/../b",
            "https://example.com/a/%2e%2E/b",
            "https://example.com/a b",
            "https://example.com/a\\b",
            "https://example.com/a#frag",
            "https://example.com/%zz",
            "https://example.com/?q='",
            "https://1.2.3/",
            "https://0x7f.1/",
            "https://256.1.1.1/",
            "https://xn--bcher-kva.example/",
            "https://exa_mple.com/",
            "https://example.com./",
            "https://[::1]/",
            "ftp://example.com/",
            "/relative",
            "not a url",
            "",
        ] {
            assert!(parse_normal_uri(bad).is_none(), "{bad}");
        }
    }
}
