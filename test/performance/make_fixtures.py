"""Build the text and image-only documents used by the reader benchmark."""

from pathlib import Path
from random import Random
from subprocess import run
from tempfile import TemporaryDirectory

from reportlab.lib.pagesizes import letter
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas


OUTPUT = Path(__file__).resolve().parents[2] / "tmp" / "reader-performance"
WORDS = ("reading response variation signal condition analysis activity sample "
         "model predicted observed population comparison interval trial estimate "
         "stimulus distribution frequency control reference experiment").split()


def index_links(pdf, pages, draw_text):
    for i in range(20):
        target = 2 + round(i * (pages - 2) / 19)
        x, y = 54 + 225 * (i // 10), 685 - 18 * (i % 10)
        if draw_text:
            pdf.drawString(x, y, f"Section {i + 1:02d}  (page {target})")
        pdf.linkRect("", f"p{target}", (x, y - 3, x + 130, y + 10), thickness=0)


def write_pdf(path, pages, image_files=None):
    pdf = Canvas(str(path), pagesize=letter, invariant=1, pageCompression=1)
    pdf.setTitle(path.stem)
    for page in range(1, pages + 1):
        pdf.bookmarkPage(f"p{page}", fit="XYZ", left=54, top=748, zoom=0)
        if image_files:
            # Hash the image content so the temporary directory does not change the PDF.
            pdf.drawImage(ImageReader(str(image_files[page - 1])), 0, 0, *letter)
        else:
            pdf.setFont("Times-Bold", 18)
            pdf.drawString(54, 740, "Document index" if page == 1 else f"Reading study, section {page}")
            body = pdf.beginText(54, 484 if page == 1 else 707)
            body.setFont("Times-Roman", 10, leading=14)
            random = Random(page)
            for _ in range(31 if page == 1 else 46):
                body.textLine(" ".join(random.choices(WORDS, k=12)).capitalize() + ".")
            pdf.drawText(body)
            pdf.drawCentredString(letter[0] / 2, 30, str(page))
        if page == 1:
            index_links(pdf, pages, draw_text=not image_files)
        pdf.showPage()
    pdf.save()


if __name__ == "__main__":
    OUTPUT.mkdir(parents=True, exist_ok=True)
    write_pdf(OUTPUT / "long-text.pdf", 400)
    with TemporaryDirectory(dir=OUTPUT) as directory:
        temp = Path(directory)
        write_pdf(temp / "source.pdf", 80)
        run(["pdftoppm", "-r", "150", "-gray", "-jpeg", "-jpegopt", "quality=85",
             str(temp / "source.pdf"), str(temp / "scan")], check=True)
        images = sorted(temp.glob("scan-*.jpg"), key=lambda path: int(path.stem.split("-")[-1]))
        write_pdf(OUTPUT / "image-only.pdf", 80, images)
