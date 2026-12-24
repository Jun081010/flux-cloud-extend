import { expect, test } from "bun:test";
import { formatBytes } from "./format";

test("大目录已选总量及大文件使用对应单位", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(2 ** 40)).toBe("1.00 TB");
  expect(formatBytes(5 * 2 ** 50)).toBe("5.00 PB");
  expect(formatBytes(3 * 2 ** 60)).toBe("3.00 EB");
});
