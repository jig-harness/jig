import { expect, test } from "bun:test";
import { buildPage } from "../build";

const reactNotice = `MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

test("the standalone page embeds its script, styles, images, font and licences", async () => {
  const page = await buildPage();
  expect(page).toContain('<div id="root"></div><script>');
  expect(page).toContain("data:image/svg+xml;base64,");
  expect(page).toContain("data:font/ttf;base64,");
  expect(page).toContain("Manrope Project Authors");
  expect(page).toContain("lucide-LICENSE.txt");
  for (const name of ["react", "react-dom", "scheduler"]) {
    expect(page).toContain(`${name}-LICENSE.txt\n${reactNotice}`);
  }
  expect(page).not.toMatch(/<(script|link) [^>]*(src|href)="https?:/);
});
