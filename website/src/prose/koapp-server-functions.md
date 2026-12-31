A server function is an exported `async` function of a module that starts with `"use server"`. The page imports it and calls it, and the call runs in Node. [Getting started](../koapp-getting-started/) shows the first one.

A call of a server function has no time limit. One case is different: in Kido.app, a function that returns a file must return it within 40 seconds.
