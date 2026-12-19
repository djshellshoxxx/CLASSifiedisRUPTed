#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    classrupted_fuzz::base64url_roundtrip(data);
});
