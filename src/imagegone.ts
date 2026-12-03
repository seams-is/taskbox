// What an engine's imageProblem says when the image isn't in its cache at all: the loop downloads it again, where any other problem reads Failing. Its own module, so tart.ts and vm.ts never import each other's values.
import { jobs } from "./copy/index.ts";
export const IMAGE_GONE: string = jobs.imageGone;
