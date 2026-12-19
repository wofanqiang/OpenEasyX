"""Local-runnable variant of the upstream easyx_hls playlist-window tests.

The upstream test uses runpy to load the whole module, which requires curl_cffi
and yt_dlp (only available inside the container's yt-dlp environment). Here we
extract just the pure `extend_window` function via AST, so the algorithm can be
verified on the host without those optional dependencies.
"""
import ast
import pathlib
import unittest

MODULE = pathlib.Path(__file__).parent / "yt-dlp/easyx/yt_dlp_plugins/postprocessor/easyx_hls.py"
tree = ast.parse(MODULE.read_text(encoding="utf-8"))
keep = []
for node in tree.body:
    if isinstance(node, ast.Import):
        keep.append(node)
    elif isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and getattr(node.value.func, "attr", "") == "compile":
        keep.append(node)
    elif isinstance(node, ast.FunctionDef) and node.name == "extend_window":
        keep.append(node)
ns = {}
exec(compile(ast.fix_missing_locations(ast.Module(body=keep, type_ignores=[])), "<hls>", "exec"), ns)
extend_window = ns["extend_window"]


def playlist(first, token="new"):
    return (
        f'#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:{first}\n#EXT-X-MAP:URI="init.mp4"\n'
        + "".join(
            f'#EXT-X-PART:DURATION=0.25,URI="{i}.part"\n#EXTINF:1,\n{i}.m4s?{token}\n'
            for i in range(first, first + 4)
        )
    ).encode()


class LiveWindowTests(unittest.TestCase):
    def test_overlap_prefers_new_urls_and_omits_old_parts(self):
        result = extend_window(playlist(10, "old"), playlist(12))
        self.assertEqual(result, playlist(12).replace(b"SEQUENCE:12", b"SEQUENCE:10").replace(
            b'#EXT-X-PART:', b"#EXTINF:1,\n10.m4s?old\n#EXTINF:1,\n11.m4s?old\n#EXT-X-PART:", 1))

    def test_adjacent_windows_keep_bounded_history_through_the_last_segment(self):
        result = playlist(0)
        for seq in range(4, 101, 4):
            result = extend_window(result, playlist(seq))
        result = extend_window(result, playlist(100) + b"#EXT-X-ENDLIST\n")
        self.assertIn(b"#EXT-X-MEDIA-SEQUENCE:88\n", result)
        self.assertEqual([line for line in result.splitlines() if not line.startswith(b"#")],
                         [f"{i}.m4s?new".encode() for i in range(88, 104)])


if __name__ == "__main__":
    unittest.main()
