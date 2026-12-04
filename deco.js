// light random ornamental decoration (new random layout on every load)
const SHAPES = [
  '<path d="M50 8c10 14 10 26 0 40-10-14-10-26 0-40zM50 92c10-14 10-26 0-40-10 14-10 26 0 40zM8 50c14-10 26-10 40 0-14 10-26 10-40 0zM92 50c-14-10-26-10-40 0 14 10 26 10 40 0z"/><circle cx="50" cy="50" r="6"/>',
  '<path d="M10 60c0-30 40-30 40 0s-30 30-30 0 22-18 22 0M90 40c0 30-40 30-40 0s30-30 30 0-22 18-22 0"/>',
  '<path d="M50 10c20 20 20 60 0 80-20-20-20-60 0-80zM20 50c20-20 60-20 80 0-20 20-60 20-80 0z" transform="scale(.9) translate(6 6)"/><circle cx="50" cy="50" r="14"/>',
];
export function decorate() {
  const box = document.getElementById("deco");
  if (!box) return;
  box.replaceChildren();
  const n = 16;
  for (let i = 0; i < n; i++) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const size = 60 + Math.random() * 120;
    s.setAttribute("viewBox", "0 0 100 100");
    s.setAttribute("width", size); s.setAttribute("height", size);
    s.setAttribute("stroke-width", "1.2");
    s.innerHTML = SHAPES[Math.floor(Math.random() * SHAPES.length)];
    s.style.left = Math.random() * 100 + "%";
    s.style.top = Math.random() * 100 + "%";
    s.style.opacity = (0.07 + Math.random() * 0.1).toFixed(2);
    s.style.transform = `translate(-50%,-50%) rotate(${Math.floor(Math.random() * 360)}deg)`;
    box.append(s);
  }
}
