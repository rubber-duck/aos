/**
 * The private line to the Access Control actor, for each view that shows it.
 * An answer does not say whose question it is about, so one is under way at a
 * time. News goes to every view.
 */
export function accessLink() {
  const { port1, port2 } = new MessageChannel();
  const views = [];
  const questions = [];
  const ask = () => port1.postMessage(questions[0].message);
  port1.onmessage = ({ data }) => {
    if (data.count !== undefined) {
      for (const view of views) view.receive(data);
      return;
    }
    const { view } = questions.shift();
    if (questions.length) ask();
    view.receive(data);
  };
  return {
    /** The actor's end. */
    port: port2,
    /** `create` gets the function that asks, and returns the view. */
    join(create) {
      const view = create((message) => {
        if (questions.push({ view, message }) === 1) ask();
      });
      views.push(view);
      return view;
    },
    close: () => port1.close(),
  };
}
