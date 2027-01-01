# Choosing Moments mock-up

Throwaway mock-up for ticket #5. It settles the design of choosing Moments and fitting them to the Target Length before the real screens are built. It uses made-up Moments, talks to nothing, and is not part of the app, its build or its checks.

Open `index.html` in a browser by double-clicking it. Nothing needs to be installed or started.

1. **Choose Moment Kinds** shows how many Proposals there are of each Moment Kind, with a box to tick for each.
2. **Keep or drop** goes through the Proposals in the order they happened. Layout A shows one at a time, with the keys K, D and U for keep, drop and undo. Layout B shows all of them at once. In both, an earlier decision can be changed.
3. **Fit the length** trims the kept Moments to the Target Length. Each Moment loses a share in proportion to how much it can lose, cut evenly from both ends. When even the shortest versions don't fit, the editor asks whether to leave out the Moment it rates lowest, leave out another one, or make the Target Length long enough for every Moment. Changing the Target Length brings back any Moments left out, so the question is asked again if they still don't fit.

The panel on the right shows where things stand after every click. Reloading the page starts over.
