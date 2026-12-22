"""Edge cases of autoclipper.privacy: deterministic, keyed non-reversible pseudonyms."""

import hashlib
import hmac

from pydantic import SecretStr

from autoclipper.privacy import pseudonymize


def test_repeated_calls_for_the_same_user_give_the_same_pseudonym_and_hide_the_name() -> None:
    salt = SecretStr("coverage-test-salt-c4")
    raw_name = "some_login_name"

    first = pseudonymize(raw_name, salt)
    second = pseudonymize(raw_name, SecretStr("coverage-test-salt-c4"))

    assert first == second
    assert len(first) == 64
    assert raw_name not in first
    assert raw_name.lower() not in first.lower()
    assert first != pseudonymize("some_other_name", salt)


def test_unicode_salt_is_encoded_as_utf8() -> None:
    raw_id = "123456789"
    salt_text = "salt-\u00fcnicode-\u5bc6\u7801"
    salt = SecretStr(salt_text)

    digest = pseudonymize(raw_id, salt)
    expected = hmac.new(
        salt_text.encode("utf-8"), raw_id.encode("utf-8"), hashlib.sha256
    ).hexdigest()

    assert digest == expected
    assert raw_id not in digest
