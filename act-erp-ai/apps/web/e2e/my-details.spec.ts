import { test, expect } from "@playwright/test";
import { SS, loginState } from "./support/self-service";

// My details is a read-only view of the signed-in employee's own record (Sam).
test.use({ storageState: "e2e/.auth/sam-details.json" });

test.beforeAll(async ({ browser }) => {
  await loginState(browser, SS.sam, "sam-details");
});

test("shows only profile and work tabs for the signed-in employee", async ({ page }) => {
  await page.goto("/dashboard/my-details");
  await expect(page.getByText(SS.sam.name).first()).toBeVisible();
  await expect(page.getByText(SS.sam.email).first()).toBeVisible();
  await expect(page.getByRole("tab")).toHaveText(["Basic info", "Work"]);
  await page.getByRole("tab", { name: "Work" }).click();
  await expect(page.getByRole("tabpanel")).toBeVisible();
  await expect(page.getByText("Olive Other")).toHaveCount(0);
});

test("has no edit controls (details are changed through a request)", async ({ page }) => {
  await page.goto("/dashboard/my-details");
  await expect(page.getByRole("button", { name: /^(edit|save)$/i })).toHaveCount(0);
  await expect(page.locator("form")).toHaveCount(0);
});

test("needs a signed-in user", async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  await page.goto(`http://localhost:${process.env.E2E_PORT}/dashboard/my-details`);
  await expect(page).toHaveURL(/\/login/);
  await ctx.close();
});
