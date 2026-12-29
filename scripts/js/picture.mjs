/**
 * A picture of the page as it is now. Gives the red, green and blue of a point,
 * from 0 to 255.
 */
export async function picture(page) {
  const png = await page.screenshot();
  const { width, data } = await page.evaluate(async (source) => {
    const image = new Image();
    image.src = `data:image/png;base64,${source}`;
    await image.decode();
    const { width, height } = image;
    const context = new OffscreenCanvas(width, height).getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);
    // As one text, because a list of so many numbers takes seconds.
    let text = "";
    for (let i = 0; i < data.length; i += 0x2000)
      text += String.fromCharCode(...data.subarray(i, i + 0x2000));
    return { width, data: btoa(text) };
  }, png.toString("base64"));
  const bytes = Buffer.from(data, "base64");
  return (x, y) => bytes.subarray(4 * (y * width + x), 4 * (y * width + x) + 3);
}
