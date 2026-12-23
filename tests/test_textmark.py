"""文字核对不接受明文、不同用户的拼接或缺少足够片段的结果。"""

import pytest

from company_chat.textmark import fragments, identify_text

KEY = bytes(range(32))
USERS = [f"@tester{i}:test.invalid" for i in range(30)]


def test_binding_and_partial_copy():
    parts = fragments(KEY, USERS[0])
    assert len(set(parts)) == 4 and all(len(x) == 14 for x in parts)
    assert set("".join(parts)) <= set("\u2060\u2061\u2062\u2063\u2064")
    assert identify_text(parts, KEY, USERS) == USERS[0]
    assert identify_text(parts[1:][::-1] + [parts[1]], KEY, USERS) == USERS[0]
    for altered in ([], parts[:2], parts[:1] * 4, parts + fragments(KEY, USERS[1])):
        assert identify_text(altered, KEY, USERS) is None
    assert identify_text(parts, KEY[::-1], USERS) is None
    assert identify_text(parts, KEY, USERS[1:]) is None


@pytest.mark.parametrize("invalid", ["普通文字", None, [0], ["x"], ["\u2060" * 14], [None] * 17])
def test_no_message_body(invalid):
    with pytest.raises(ValueError):
        identify_text(invalid, KEY, USERS)
