"use strict";

document.getElementById("token").addEventListener("keydown", event => {
  if (event.key === "Enter") {
    event.preventDefault();
    document.getElementById("connect").click();
  }
});
