"""Portable artifact-scan regressions; synthetic data, no imports from the app."""

import base64
import importlib.util
import os
import py_compile
import re
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "scan_artifacts", Path(__file__).parents[1] / "scripts/macos/scan-artifacts.py"
)
scanner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scanner)


class ArtifactScanTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = Path(self.temp.name)

    def scan(self, **kwargs):
        scanner.scan(self.app, "/test-build-root", "/test-user-home", **kwargs)

    def test_delimiter_only_source_and_checked_hash_bytecode(self):
        source = self.app / "ssh.py"
        source.write_text('_SK_START = b"-----BEGIN OPENSSH PRIVATE KEY-----"\n')
        py_compile.compile(source, dfile="ssh.py", doraise=True,
                           invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
        self.scan()
        source.unlink()  # The scanner must not need source or execute bytecode.
        self.scan()

    def test_key_payload_rejected_in_all_file_types(self):
        for label in (b"PRIVATE KEY", b"RSA PRIVATE KEY", b"EC PRIVATE KEY",
                      b"OPENSSH PRIVATE KEY", b"ENCRYPTED PRIVATE KEY"):
            # Intentionally synthetic base64, not a usable key; also detect
            # truncated keys with no END delimiter, in wrapped/CRLF forms.
            for newline in (b"\n", b"\r\n", rb"\n", rb"\r\n"):
                payload = b"-----BEGIN " + label + b"-----" + newline
                payload += (b"YWJjZGVmZ2hpamts" + newline) * 4
                for suffix in (".pem", ".bin", ".py", ".pyi", ".pyc"):
                    with self.subTest(label=label, newline=newline, suffix=suffix):
                        path = self.app / ("fixture" + suffix)
                        path.write_bytes(payload)
                        with self.assertRaisesRegex(ValueError, "Private key content"):
                            self.scan()
                        path.unlink()

    def test_actual_compiled_key_constant_rejected(self):
        source = self.app / "fixture.py"
        payload = b"-----BEGIN PRIVATE KEY-----\n" + b"YWJjZGVm" * 8 + b"\n"
        source.write_text("KEY = " + repr(payload) + "\n")
        py_compile.compile(source, dfile="fixture.py", doraise=True,
                           invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
        source.unlink()
        with self.assertRaisesRegex(ValueError, "Private key content"):
            self.scan()

    def test_legacy_encrypted_pem_rejected(self):
        (self.app / "fixture.dat").write_bytes(
            b"-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n"
            b"DEK-Info: AES-256-CBC,0123456789ABCDEF\n\n" + b"YWJjZGVm" * 8
        )
        with self.assertRaisesRegex(ValueError, "Private key content"):
            self.scan()

    def test_valid_pkcs8_key_with_unusual_whitespace_rejected(self):
        # Public deterministic Ed25519 PKCS#8 test material, never a real credential.
        # These header forms are accepted by OpenSSL, including FF/VT and repeated CR.
        body = base64.b64encode(bytes.fromhex("302e020100300506032b657004220420") + bytes(range(32)))
        for whitespace in (b" ", b"\t", b"\f", b"\v", b"\r", b"\r\r"):
            with self.subTest(whitespace=whitespace):
                payload = b"-----BEGIN PRIVATE KEY-----" + whitespace + b"\n"
                payload += body + b"\n-----END PRIVATE KEY-----\n"
                (self.app / "fixture.pem").write_bytes(payload)
                with self.assertRaisesRegex(ValueError, "Private key content"):
                    self.scan()

    def test_whitespace_in_base64_payload_rejected(self):
        body = base64.b64encode(bytes.fromhex("302e020100300506032b657004220420") + bytes(range(32)))
        for whitespace in (b" ", b"\t", b"\f", b"\v", b"\r\n"):
            with self.subTest(whitespace=whitespace):
                wrapped = whitespace.join(body[i:i+16] for i in range(0, len(body), 16))
                (self.app / "fixture.pem").write_bytes(
                    b"-----BEGIN PRIVATE KEY-----\n" + wrapped + b"\n-----END PRIVATE KEY-----\n"
                )
                with self.assertRaisesRegex(ValueError, "Private key content"):
                    self.scan()

    def test_existing_filename_checks_preserved(self):
        for name in (".env", ".env.local", ".git-credentials", "fixture.pfx", "fixture.key",
                     "keychain.keychain-db", "notary.p8", "identity.P12"):
            path = self.app / name
            path.touch()
            with self.assertRaisesRegex(ValueError, "Forbidden"):
                self.scan()
            path.unlink()

    @unittest.skipUnless(os.name == "posix", "macOS bundle links")
    def test_scan_does_not_follow_links_outside_the_bundle(self):
        app = self.app / "sample.app"
        app.mkdir()
        (app / "python").write_bytes(b"fixture")
        (app / "alias").symlink_to("python")
        scanner.scan(app, "", "")
        (self.app / "outside").write_bytes(b"github_pat_" + b"a" * 30)
        (app / "external").symlink_to("../outside")
        with self.assertRaisesRegex(ValueError, "link"):
            scanner.scan(app, "", "")

    def test_existing_token_and_path_checks_preserved(self):
        path = self.app / "fixture.bin"
        for data in (b"github_pat_" + b"a" * 30, b"ghp_" + b"a" * 30,
                     b"/test-build-root/file", b"/test-user-home/file"):
            path.write_bytes(data)
            with self.assertRaisesRegex(ValueError, "Sensitive data"):
                self.scan()
        self.scan(is_ci=True)  # CI keeps the previous home-path exception only.
        path.write_bytes(b"/test-build-root/file")
        with self.assertRaisesRegex(ValueError, "Sensitive data"):
            self.scan(is_ci=True)


class WindowsProviderKeyScanTests(unittest.TestCase):
    def test_emacs_dictionary_only_skips_exact_symbols(self):
        script = Path(__file__).parents[1] / "scripts/verify-artifacts.ps1"
        rule = re.search(r"^\$emacsSymbols = '(.*)'$", script.read_text(), re.MULTILINE)
        self.assertIsNotNone(rule)
        for symbol in ("ask-user-about-supersession-threat", "userlock--ask-user-about-supersession-threat",
                       "files--ask-user-about-large-file", "erilog-sk-prompt-state-selector"):
            self.assertEqual(re.sub(rule[1], "", f"|{symbol}|"), "||")
            for other in (symbol + "-extra", "sk-" + symbol, symbol[symbol.index("sk-"):]):
                self.assertIsNone(re.search(rule[1], f"|{other}|"))

    def test_quoted_markdown_group_names_are_not_keys(self):
        script = Path(__file__).parents[1] / "scripts/verify-artifacts.ps1"
        pattern = re.search(r"^\$providerKeyPattern = '(.*)'$", script.read_text(), re.MULTILINE)
        self.assertIsNotNone(pattern, "Test the rule used by the Windows artifact verifier")
        scan = re.compile(pattern[1], re.IGNORECASE)
        for shape in ("linear", "radial", "conic"):
            for name in ("from-pos", "from-color", "to-color"):
                literal = f'"mask-image-{shape}-{name}"'
                with self.subTest(literal=literal):
                    self.assertIsNone(scan.search(literal))
                    self.assertIsNotNone(scan.search(literal.replace("mask-", "sk-")))
                    self.assertIsNotNone(scan.search(literal[:-1] + '-extra"'))
        self.assertIsNotNone(scan.search('"sk-' + 'a' * 32 + '"'))
        self.assertIsNotNone(scan.search('prefixsk-' + 'a' * 32))


if __name__ == "__main__":
    unittest.main()
