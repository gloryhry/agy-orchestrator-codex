import importlib.util
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


class LoginCollectionTest(unittest.TestCase):
    def setUp(self):
        self.resolve_alias = Mock()
        secret = SimpleNamespace(
            Collection=SimpleNamespace(for_alias_sync=self.resolve_alias),
            CollectionFlags=SimpleNamespace(NONE=0),
        )
        gi = SimpleNamespace(require_version=Mock())
        repository = SimpleNamespace(Secret=secret)
        helper = Path(__file__).resolve().parents[1] / "lab" / "google-credential-slot-linux.py"
        spec = importlib.util.spec_from_file_location("linux_credential_slot", helper)
        self.slot = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {"gi": gi, "gi.repository": repository}):
            spec.loader.exec_module(self.slot)

    def test_uses_canonical_login_before_any_alias(self):
        login = SimpleNamespace(get_object_path=lambda: "/org/freedesktop/secrets/collection/login")
        other = SimpleNamespace(get_object_path=lambda: "/org/freedesktop/secrets/collection/other")
        service = SimpleNamespace(get_collections=lambda: [other, login])
        self.assertIs(self.slot.login_collection(service), login)
        self.resolve_alias.assert_not_called()

    def test_falls_back_to_login_alias_and_never_default(self):
        service = SimpleNamespace(get_collections=lambda: [])
        self.assertIs(self.slot.login_collection(service), self.resolve_alias.return_value)
        self.resolve_alias.assert_called_once_with(service, "login", 0, None)
