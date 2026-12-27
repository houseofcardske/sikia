// Sikia: duplicate protection for customers.
//  - Adding or editing a customer is refused if the phone number or email already belongs to someone else
//    (07.., 7.., +254.. and 254.. are treated as the same Kenyan number).
//  - Supervisors and admins can delete a customer who has no history, to clean up test entries.
// Run from the "sikia" folder:  node fix-duplicates.mjs
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const apiFile = path.join(root, "apps/api/src/customers.ts");
const webFile = path.join(root, "apps/web/src/Customers.tsx");
const cssFile = path.join(root, "apps/web/src/styles.css");
if (!fs.existsSync(apiFile) || !fs.existsSync(webFile)) {
  console.error("Run this from the sikia folder, after the customers step (add-customers.mjs).");
  process.exit(1);
}

/** Edit a file whatever its line endings; returns false (and says so) if a piece is not found. */
function edit(file, marker, steps) {
  const raw = fs.readFileSync(file, "utf8");
  if (raw.includes(marker)) {
    console.log("skipped " + path.relative(root, file) + " (already updated)");
    return;
  }
  const crlf = raw.includes("\r\n");
  let s = raw.replace(/\r\n/g, "\n");
  for (const [find, repl] of steps) {
    if (!s.includes(find)) {
      console.log("!! Could not update " + path.relative(root, file) + " automatically. Nothing was changed there. Tell Claude this was not found:\n   " + find.split("\n")[0].slice(0, 90));
      return;
    }
    s = s.replace(find, () => repl);
  }
  fs.writeFileSync(file, crlf ? s.replace(/\n/g, "\r\n") : s);
  console.log("updated " + path.relative(root, file));
}

// ------------------------------------------------------------ API
edit(apiFile, "findDuplicate", [
  [
    'const clean = (v: string | undefined) => (v === undefined ? undefined : v.trim() === "" ? null : v.trim());',
    String.raw`const clean = (v: string | undefined) => (v === undefined ? undefined : v.trim() === "" ? null : v.trim());

/** One standard form for a phone number, so 0747 706 729, 747706729 and +254747706729 match. */
function phoneKey(raw: string | null | undefined): string | null {
  const d = (raw ?? "").replace(/\D/g, "");
  if (!d) return null;
  if (d.startsWith("254") && d.length === 12) return d;
  if (d.startsWith("0") && d.length === 10) return "254" + d.slice(1);
  if (d.length === 9 && (d[0] === "7" || d[0] === "1")) return "254" + d;
  return d;
}
const tidyPhone = (raw: string | null | undefined) => {
  const k = phoneKey(raw);
  return k ? "+" + k : null;
};
const tidyEmail = (raw: string | null | undefined) => {
  const e = (raw ?? "").trim().toLowerCase();
  return e || null;
};

/** Is this phone or email already used by another customer of the same company? */
async function findDuplicate(tenantId: string, phone: string | null | undefined, email: string | null | undefined, exceptId?: string) {
  const key = phoneKey(phone);
  const mail = tidyEmail(email);
  if (!key && !mail) return null;
  const rows = await prisma.contact.findMany({
    where: { tenantId, ...(exceptId ? { id: { not: exceptId } } : {}), OR: [{ phone: { not: null } }, { email: { not: null } }] },
    select: { id: true, name: true, phone: true, email: true },
  });
  for (const r of rows) {
    if (key && phoneKey(r.phone) === key) return { id: r.id, name: r.name, by: "phone number" };
    if (mail && tidyEmail(r.email) === mail) return { id: r.id, name: r.name, by: "email address" };
  }
  return null;
}
const dupMessage = (d: { name: string; by: string }) => "A customer with this " + d.by + " already exists: " + d.name + ". Open them instead of adding a second record.";`,
  ],
  // create
  [
    `    const b = parsed.data;
    const made = await prisma.contact.create({
      data: {
        tenantId: user.tenantId,
        name: b.name,
        company: clean(b.company) ?? null,
        phone: clean(b.phone) ?? null,
        email: clean(b.email) ?? null,`,
    `    const b = parsed.data;
    const dup = await findDuplicate(user.tenantId, b.phone, b.email);
    if (dup) return reply.code(409).send({ error: dupMessage(dup), existingId: dup.id });
    const made = await prisma.contact.create({
      data: {
        tenantId: user.tenantId,
        name: b.name,
        company: clean(b.company) ?? null,
        phone: tidyPhone(b.phone),
        email: tidyEmail(b.email),`,
  ],
  // edit
  [
    `    const b = parsed.data;
    await prisma.contact.update({`,
    `    const b = parsed.data;
    const dup = await findDuplicate(user.tenantId, b.phone, b.email, id);
    if (dup) return reply.code(409).send({ error: dupMessage(dup), existingId: dup.id });
    await prisma.contact.update({`,
  ],
  [
    "...(b.phone !== undefined ? { phone: clean(b.phone) } : {}),",
    "...(b.phone !== undefined ? { phone: tidyPhone(b.phone) } : {}),",
  ],
  [
    "...(b.email !== undefined ? { email: clean(b.email) } : {}),",
    "...(b.email !== undefined ? { email: tidyEmail(b.email) } : {}),",
  ],
  // detail: tell the screen whether this person may delete
  [
    `    return {
      customer: {
        id: c.id,`,
    `    return {
      canDelete: currentUser(req).role !== "AGENT",
      customer: {
        id: c.id,`,
  ],
  // delete route, added before the PATCH route
  [
    `  // Change a customer's details.`,
    `  // Delete a customer. Supervisors and admins only, and only if the customer has no history.
  app.delete("/customers/:id", { preHandler: requireAuth("SUPERVISOR", "ADMIN") }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const c = await prisma.contact.findFirst({
      where: { id, tenantId: user.tenantId },
      include: { _count: { select: { conversations: true, deals: true, payments: true } } },
    });
    if (!c) return reply.code(404).send({ error: "Customer not found." });
    if (c._count.conversations + c._count.deals + c._count.payments > 0) {
      return reply.code(409).send({ error: "This customer has calls, chats, deals or payments on record, so they cannot be deleted. Edit their details instead." });
    }
    await prisma.contact.delete({ where: { id } });
    await prisma.eventLog.create({
      data: { tenantId: user.tenantId, actorId: user.id, action: "customer.deleted", entity: "Contact", entityId: id },
    });
    return { ok: true };
  });

  // Change a customer's details.`,
  ],
]);

// ------------------------------------------------------------ web
edit(webFile, "existingId", [
  [
    `  if (!r.ok) throw new Error(d.error ?? "Something went wrong. Please try again.");
  return d;`,
    `  if (!r.ok) throw Object.assign(new Error(d.error ?? "Something went wrong. Please try again."), { existingId: d.existingId as string | undefined });
  return d;`,
  ],
  [
    "type Detail = {",
    "type Detail = {\n  canDelete?: boolean;",
  ],
  // form gets an "open the existing customer" button
  [
    "function CustomerForm(props: { initial: Values; title: string; busy: boolean; error: string; onSave: (v: Values) => void; onCancel: () => void }) {",
    "function CustomerForm(props: { initial: Values; title: string; busy: boolean; error: string; existingId?: string; onOpenExisting?: (id: string) => void; onSave: (v: Values) => void; onCancel: () => void }) {",
  ],
  [
    `      {props.error && <p className="problem" role="alert">{props.error}</p>}`,
    `      {props.error && <p className="problem" role="alert">{props.error}</p>}
      {props.existingId && props.onOpenExisting && (
        <p><button type="button" className="btn quiet" onClick={() => props.onOpenExisting!(props.existingId!)}>Open the existing customer</button></p>
      )}`,
  ],
  [
    `  const [showAll, setShowAll] = useState(false);`,
    `  const [showAll, setShowAll] = useState(false);
  const [existingId, setExistingId] = useState<string | undefined>(undefined);
  const [confirmDelete, setConfirmDelete] = useState(false);`,
  ],
  [
    `    setShowAll(false);
    setError("");
    loadDetail(id);`,
    `    setShowAll(false);
    setError("");
    setExistingId(undefined);
    setConfirmDelete(false);
    loadDetail(id);`,
  ],
  [
    `    setBusy(true);
    setFormError("");
    try {`,
    `    setBusy(true);
    setFormError("");
    setExistingId(undefined);
    try {`,
  ],
  [
    `      setFormError((e as Error).message);
    } finally {`,
    `      setFormError((e as Error).message);
      setExistingId((e as Error & { existingId?: string }).existingId);
    } finally {`,
  ],
  [
    `  const c = detail?.customer;`,
    `  async function remove() {
    if (!selected) return;
    setBusy(true);
    try {
      await call("/customers/" + selected, { method: "DELETE" });
      setSelected(null);
      setDetail(null);
      setConfirmDelete(false);
      setError("");
      loadList();
    } catch (e) {
      setError((e as Error).message);
      setConfirmDelete(false);
    } finally {
      setBusy(false);
    }
  }

  const c = detail?.customer;`,
  ],
  // pass the new props to both forms
  [
    `initial={{ name: "", company: "", phone: "", email: "" }} busy={busy} error={formError} onSave={save}`,
    `initial={{ name: "", company: "", phone: "", email: "" }} busy={busy} error={formError} existingId={existingId} onOpenExisting={pick} onSave={save}`,
  ],
  [
    `email: c.email ?? "" }} busy={busy} error={formError} onSave={save}`,
    `email: c.email ?? "" }} busy={busy} error={formError} existingId={existingId} onOpenExisting={pick} onSave={save}`,
  ],
  // delete button next to Edit
  [
    `                <button className="btn quiet" onClick={() => { setMode("edit"); setFormError(""); }}>Edit details</button>`,
    `                <button className="btn quiet" onClick={() => { setMode("edit"); setFormError(""); setExistingId(undefined); }}>Edit details</button>
                {detail.canDelete && !confirmDelete && <button className="btn quiet danger" onClick={() => setConfirmDelete(true)}>Delete</button>}
                {detail.canDelete && confirmDelete && (
                  <span className="confirm-del" role="alert">
                    Delete {c.name}?
                    <button className="btn danger-solid" disabled={busy} onClick={remove}>Yes, delete</button>
                    <button className="btn quiet" onClick={() => setConfirmDelete(false)}>Keep</button>
                  </span>
                )}`,
  ],
]);

{
  const marker = "/* --- duplicate protection --- */";
  const css = fs.existsSync(cssFile) ? fs.readFileSync(cssFile, "utf8") : "";
  if (css.includes(marker)) console.log("skipped apps/web/src/styles.css (already updated)");
  else {
    fs.writeFileSync(
      cssFile,
      css +
        `

${marker}
.thread-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.btn.danger { color: #9b2c2c; border-color: #e1c4c4; }
.btn.danger-solid { background: #9b2c2c; color: #fff; border-color: #9b2c2c; width: auto; padding: 6px 14px; }
.confirm-del { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px; font-weight: 600; }
.confirm-del .btn { width: auto; padding: 6px 14px; }
`
    );
    console.log("updated apps/web/src/styles.css");
  }
}

// ------------------------------------------------------------ tidy up existing records (once)
console.log(`
Done. The API restarts by itself and the web app reloads by itself.

Try it:
  1. Customers > Add customer. Use the same phone number as someone who exists
     (for example 0747 706 729 for the Test Wanjiru record). You should see
     "A customer with this phone number already exists" and an "Open the existing customer" button.
  2. Sign in as a supervisor or admin, open one of the two Test Wanjiru records and press Delete,
     then "Yes, delete". Agents do not see the Delete button.
  3. Delete only works for a customer with no calls, chats, deals or payments.
`);
