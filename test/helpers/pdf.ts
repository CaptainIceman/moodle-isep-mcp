export function pdf(text: string) {
  const stream = 'BT /F1 14 Tf 50 150 Td (' + text + ') Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
  ];
  let file = '%PDF-1.4\n';
  let xref = 'xref\n0 7\n0000000000 65535 f \n';
  objects.forEach((obj, i) => {
    xref += String(file.length).padStart(10, '0') + ' 00000 n \n';
    file += i + 1 + ' 0 obj\n' + obj + '\nendobj\n';
  });
  return Buffer.from(
    file + xref + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + file.length + '\n%%EOF',
  );
}
