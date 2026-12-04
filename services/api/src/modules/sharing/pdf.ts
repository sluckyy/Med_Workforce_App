import PDFDocument from "pdfkit";
import type { ShareBundle } from "./bundle.js";

/**
 * The human-readable half of the spec's "PDF pack plus structured
 * manifest": the same snapshot the recipient sees on screen, laid out
 * for printing or filing, with every page watermarked for the recipient
 * so a forwarded copy carries who it was issued to and when.
 *
 * Deliberately plain: no fonts or images beyond pdfkit's built-ins, so
 * the API image needs nothing extra and the output is deterministic for
 * a given snapshot.
 */
export interface PackMetadata {
  shareId: string;
  recipientLabel: string | null;
  snapshotAt: Date | null;
  expiresAt: Date;
  generatedAt: Date;
}

const fmtDate = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-AU", { day: "2-digit", month: "short", year: "numeric" }) : "—";
const fmtDateTime = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleString("en-AU", { timeZone: "Australia/Adelaide", hour12: false, timeZoneName: "short" }) : "—";

export function renderCredentialPack(bundle: ShareBundle, meta: PackMetadata): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 56, info: { Title: "Credential pack", Author: "Medical Workforce Passport" } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const watermarkText = [
      meta.recipientLabel ? `Issued to ${meta.recipientLabel}` : "Shared copy",
      fmtDate(meta.generatedAt),
      `Ref ${meta.shareId.slice(0, 8)}`,
    ].join("  ·  ");
    // Page furniture is drawn with the bottom margin suspended and the
    // text cursor saved: pdfkit starts a new page whenever text reaches the
    // bottom margin, and a footer drawn below it from inside the pageAdded
    // handler would otherwise add pages forever.
    const decorate = () => {
      const { x, y } = doc;
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.save();
      doc.rotate(-32, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc.font("Helvetica-Bold").fontSize(30).fillColor("#000000").opacity(0.09);
      for (const dy of [-220, -20, 180]) {
        doc.text(watermarkText, 0, doc.page.height / 2 + dy, { width: doc.page.width, align: "center", lineBreak: false });
      }
      doc.restore();
      doc.save();
      doc.font("Helvetica").fontSize(8).fillColor("#666666").opacity(1);
      doc.text(
        `Medical Workforce Passport · share ${meta.shareId} · snapshot ${fmtDateTime(meta.snapshotAt)} · link expires ${fmtDateTime(meta.expiresAt)}`,
        56,
        doc.page.height - 40,
        { width: doc.page.width - 112, align: "center", lineBreak: false },
      );
      doc.restore();
      doc.page.margins.bottom = bottom;
      doc.x = x;
      doc.y = y;
    };
    doc.on("pageAdded", decorate);
    decorate();

    doc.font("Helvetica-Bold").fontSize(20).fillColor("#111111").text("Credential pack");
    doc.moveDown(0.3);
    doc.font("Helvetica").fontSize(11).fillColor("#333333");
    doc.text(`Practitioner: ${bundle.practitioner?.displayName ?? "—"}`);
    doc.text(`Shared with: ${meta.recipientLabel ?? "—"}`);
    doc.text(`Snapshot taken: ${fmtDateTime(meta.snapshotAt)}`);
    doc.text(`Generated: ${fmtDateTime(meta.generatedAt)}  ·  Link expires: ${fmtDateTime(meta.expiresAt)}`);
    doc.moveDown(0.5);
    doc.fontSize(9).fillColor("#666666").text(
      "This pack reproduces exactly what the practitioner chose to share, as their record stood when the share was created. " +
        "Later changes to their record do not appear here. Status reflects the platform's verification state at that moment; " +
        "a DECLARED item has been asserted by the practitioner and not yet verified.",
    );
    doc.moveDown();

    const section = (title: string) => {
      doc.moveDown(0.5);
      doc.font("Helvetica-Bold").fontSize(13).fillColor("#111111").text(title);
      doc.moveTo(56, doc.y + 2).lineTo(doc.page.width - 56, doc.y + 2).strokeColor("#cccccc").stroke();
      doc.moveDown(0.5);
    };
    const LEFT = 56;
    const VALUE_X = 170;
    const row = (label: string, value: string) => {
      const y = doc.y;
      doc.font("Helvetica").fontSize(10).fillColor("#555555").text(label, LEFT, y, { width: VALUE_X - LEFT - 8, lineBreak: false });
      doc.fillColor("#111111").text(value, VALUE_X, y, { width: doc.page.width - LEFT - VALUE_X });
      doc.x = LEFT;
    };

    section(`Credentials (${bundle.credentials.length})`);
    if (bundle.credentials.length === 0) doc.font("Helvetica").fontSize(10).fillColor("#666666").text("None included.");
    for (const c of bundle.credentials) {
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#111111").text(`${c.name}  —  ${c.status}`);
      row("Category", c.category);
      row("Issuer", c.issuer ?? "—");
      row("Reference", c.referenceNumber ?? "—");
      row("Issued / expires", `${fmtDate(c.issueDate)}  /  ${fmtDate(c.expiryDate)}`);
      doc.moveDown(0.6);
    }

    if (bundle.proceduralEndorsements.length > 0) {
      section(`Procedural endorsements (${bundle.proceduralEndorsements.length})`);
      for (const e of bundle.proceduralEndorsements) {
        doc.font("Helvetica-Bold").fontSize(11).fillColor("#111111").text(`${e.endorsementType.replaceAll("_", " ")}  —  ${e.currencyStatus}`);
        row("Awarding body", e.awardingBody ?? "—");
        row("Awarded", fmtDate(e.awardedAt));
        doc.moveDown(0.6);
      }
    }

    doc.end();
  });
}
