(() => {
  const enroll = document.getElementById("course-enroll");
  enroll?.addEventListener("click", () => {
    const goal = document.querySelector('input[name="goal"][value="Підготовка до НМТ"]');
    if (goal) { goal.checked = true; goal.dispatchEvent(new Event("change", { bubbles: true })); }
    const message = document.getElementById("user-message");
    if (message && !message.value.trim()) message.value = "Хочу записатися на курс НМТ-2027 з Катериною Колісник.";
  });
})();
