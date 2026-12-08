from __future__ import annotations

import pathlib
import tempfile
import unittest

from scripts.tests.workflow_text import (
    comment_out,
    has_line,
    workflow_files,
    workflow_job,
    workflow_jobs,
    workflow_step,
)


class HasLineTests(unittest.TestCase):
    def test_a_whole_line_counts_with_or_without_a_comment(self) -> None:
        for text in (
            "    actions: read\n",
            "    actions: read  # the channel's runs\n",
            "    actions: read\t# tab before the comment\n",
            "    actions: read   \n",
            "actions: read",
        ):
            with self.subTest(text=text):
                self.assertTrue(has_line(text, "actions: read"))

    def test_a_weakened_or_commented_line_does_not_count(self) -> None:
        for text in (
            "    # actions: read\n",
            "    actions: read#nospace\n",
            "    actions: write # actions: read\n",
            "    actions: readonly\n",
            "    if: always() || true\n",
            "    x: actions: read\n",
        ):
            with self.subTest(text=text):
                line = "if: always()" if "if:" in text else "actions: read"
                self.assertFalse(has_line(text, line))


class CommentOutTests(unittest.TestCase):
    def test_an_indent_pins_the_line_to_that_depth(self) -> None:
        self.assertTrue(has_line("  queue: max\n", "queue: max", indent="  "))
        self.assertTrue(has_line("  queue: max  # why\n", "queue: max", indent="  "))
        self.assertFalse(has_line("    queue: max\n", "queue: max", indent="  "))
        self.assertFalse(has_line("queue: max\n", "queue: max", indent="  "))

    def test_it_comments_out_the_line_and_keeps_its_comment(self) -> None:
        text = "jobs:\n  publish:\n    permissions:\n      actions: read  # why\n      contents: read\n"
        broken = comment_out(text, "actions: read")
        self.assertEqual("jobs:\n  publish:\n    permissions:\n      # actions: read  # why\n      contents: read\n", broken)
        self.assertFalse(has_line(broken, "actions: read"))
        self.assertTrue(has_line(broken, "contents: read"))

    def test_it_fails_when_the_line_is_not_there(self) -> None:
        with self.assertRaises(AssertionError):
            comment_out("    actions: write\n", "actions: read")


class WorkflowFilesTests(unittest.TestCase):
    def test_yml_and_yaml_files_are_workflows_and_directories_are_not(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp)
            for name in ("a.yml", "b.yaml", "notes.md"):
                (folder / name).write_text("", encoding="utf-8")
            (folder / "x.yml").mkdir()
            (folder / "y.yaml").mkdir()
            # A link is not a regular file, even when it points at one.
            (folder / "z.yml").symlink_to(folder / "a.yml")
            self.assertEqual(["a.yml", "b.yaml"], [path.name for path in workflow_files(folder)])

    def test_the_real_folder_has_the_shipped_workflows(self) -> None:
        self.assertEqual(
            {
                "ci.yml",
                "commits.yml",
                "release.yml",
                "tla-configured-provider.yml",
            },
            {path.name for path in workflow_files()},
        )


class WorkflowJobsTests(unittest.TestCase):
    def test_the_jobs_block_ends_at_a_top_level_key(self) -> None:
        workflow = "on: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\nenv:\n  b: 1\n"
        self.assertEqual({"a": "    runs-on: ubuntu-24.04\n"}, workflow_jobs(workflow))

    def test_a_workflow_with_no_job_read_is_an_error(self) -> None:
        for workflow in ("on: push\n", "on: push\njobs:\n    a:\n        runs-on: ubuntu-24.04\n"):
            with self.subTest(workflow=workflow):
                with self.assertRaises(AssertionError):
                    workflow_jobs(workflow)


class WorkflowSpansTests(unittest.TestCase):
    def test_a_step_ends_at_the_next_step_or_job(self) -> None:
        workflow = (
            "jobs:\n"
            "  one:\n"
            "    steps:\n"
            "      - name: First\n"
            "        run: echo one\n"
            "      - run: echo unnamed\n"
            "      - name: Second\n"
            "        run: echo two\n"
            "      -\n"
            "        run: echo bare\n"
            "      - name: Empty\n"
            "      - name: Third\n"
            "        run: echo three\n"
            "  two:\n"
            "    steps:\n"
            "      - name: Empty last\n"
            "  three:\n"
            "    steps:\n"
            "      - name: Before a header with a trailing space\n"
            "        run: echo spaced\n"
            "  four: \n"
            "    steps:\n"
            "      - name: Before a header with a comment\n"
            "        run: echo commented\n"
            "  five:  # the last job\n"
            "    steps:\n"
            "      - name: Last\n"
            "        run: echo last\n"
            "env:\n"
            "  GLOBAL: value\n"
        )
        for name, expected in (
            ("First", "        run: echo one\n"),
            ("Second", "        run: echo two\n"),
            ("Empty", ""),
            ("Third", "        run: echo three\n"),
            ("Empty last", ""),
            ("Before a header with a trailing space", "        run: echo spaced\n"),
            ("Before a header with a comment", "        run: echo commented\n"),
            ("Last", "        run: echo last\n"),
        ):
            with self.subTest(step=name):
                self.assertEqual(expected, workflow_step(workflow, f"      - name: {name}\n"))

    def test_a_job_ends_at_the_next_job_header_or_top_level_key(self) -> None:
        workflow = (
            "jobs:\n"
            "  one:\n"
            "    runs-on: ubuntu-latest\n"
            "  two: \n"
            "    runs-on: macos-latest\n"
            "  three:  # the last job\n"
            "    runs-on: windows-latest\n"
            "env:\n"
            "  GLOBAL: value\n"
        )
        for name, expected in (
            ("one", "    runs-on: ubuntu-latest\n"),
            ("two", "    runs-on: macos-latest\n"),
            ("three", "    runs-on: windows-latest\n"),
        ):
            with self.subTest(job=name):
                self.assertEqual(expected, workflow_job(workflow, name))
        with self.subTest(job="no jobs: block"):
            with self.assertRaises(AssertionError):
                workflow_job("on:\n  one:\n    types: [published]\n", "one")
        with self.subTest(job="missing"):
            with self.assertRaises(AssertionError):
                workflow_job(workflow, "four")
        with self.subTest(job="a key under env:, not a job"):
            with self.assertRaises(AssertionError):
                workflow_job(workflow, "GLOBAL")

    def test_a_job_reads_only_job_headers_inside_jobs(self) -> None:
        for name, workflow, expected in (
            ("an empty job", "jobs:\n  one:\n  two:\n    runs-on: b\n", ""),
            ("an empty last job with no final newline", "jobs:\n  zero:\n    runs-on: a\n  one:", ""),
            (
                "the same name under on: before jobs:",
                "on:\n  one:\n    types: [published]\njobs:\n  one:\n    runs-on: real\n",
                "    runs-on: real\n",
            ),
            (
                "the same name under env: before jobs:",
                "env:\n  one: true\njobs:\n  one:\n    runs-on: real\n",
                "    runs-on: real\n",
            ),
            (
                "a key with no space after its colon",
                "jobs:\n  one:not_a_header\n    runs-on: fake\n  one:\n    runs-on: real\n",
                "    runs-on: real\n",
            ),
            ("a jobs: line with a comment", "jobs:  # all jobs\n  one:\n    runs-on: real\n", "    runs-on: real\n"),
        ):
            with self.subTest(workflow=name):
                self.assertEqual(expected, workflow_job(workflow, "one"))


if __name__ == "__main__":
    unittest.main()
