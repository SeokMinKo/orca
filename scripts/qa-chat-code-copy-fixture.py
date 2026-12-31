"""Synthetic inputs for isolated native clipboard QA. The fixture has no clipboard or logging calls."""

def code_case():
    fence = chr(96) * 4
    symbol = chr(0xD55C) + chr(0x1F984)
    first = "\t " + symbol + " \t\r\n\r\n  " + chr(38) + chr(60) + chr(62) + chr(92) + fence[:3]
    repeated = symbol * 320 + " \t\r\n"
    blocks = [first, repeated, repeated]
    markdown = "\r\n\r\n".join(
        fence + info + "\r\n" + body + "\r\n" + fence
        for info, body in zip(("sh", "", ""), blocks)
    )
    markdown += "\r\n\r\n" + chr(96) + symbol + chr(96)
    return markdown, tuple(blocks)
