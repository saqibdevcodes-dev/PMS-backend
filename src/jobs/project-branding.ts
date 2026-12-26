import { db } from '../database/client.js';
import { readObject } from '../integrations/storage.js';
import { found } from '../common/errors.js';

export type DocumentBranding = { name: string; logo?: Buffer | string; timezone?: string };

// Call only after authorising access to the project/document. Missing project artwork
// falls back to its name, not to another project's logo.
export async function projectBranding(
  projectId: string,
  letter = false,
): Promise<DocumentBranding> {
  const project = found(
    await db.project.findUnique({
      where: { id: projectId },
      select: {
        name: true,
        timezone: true,
        printLogo: true,
        printProjectName: true,
        logo: { select: { key: true, purpose: true, mime: true } },
      },
    }),
  );
  const identity = {
    name: letter && project.printProjectName === false ? '' : project.name,
    ...(project.timezone ? { timezone: project.timezone } : {}),
  };
  const logo = letter && project.printLogo === false ? null : project.logo;
  if (logo) {
    if (logo.purpose === 'PROJECT_LOGO' && ['image/png', 'image/jpeg'].includes(logo.mime)) {
      try {
        return { ...identity, logo: await readObject(logo.key) };
      } catch {
        return identity;
      }
    }
    return identity;
  }
  return identity;
}

export function drawDocumentBrand(
  doc: PDFKit.PDFDocument,
  branding: DocumentBranding,
  x: number,
  y: number,
  width = 156,
  height = 49,
) {
  if (branding.logo) {
    try {
      doc.image(branding.logo, x, y, { fit: [width, height], valign: 'center' });
      return;
    } catch {
      /* A damaged logo must not prevent a financial document from printing. */
    }
  }
  doc
    .font('Helvetica-Bold')
    .fontSize(12)
    .fillColor('#203249')
    .text(branding.name, x, y, { width, height, ellipsis: true });
}
