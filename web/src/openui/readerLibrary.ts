import "./zodConfig"; // must stay first: see that file
import { libraryWith } from "./media";

// The read-only OpenUI library for published posts (specs T061). A reader can sort, expand and hover; a reader can not act. So
// this library holds only components that show: content, tables, charts, lists, sections and tags. Not in it, and therefore
// unknown to the parser (the block falls back to its plain text): forms and every input, buttons and icon buttons, follow-ups,
// images, carousels and the card blocks. No action step exists either, so even a program that somehow named one has nothing to
// run. internal/blog/openui.go (readerComponents) is the server's copy of this list; a test on each side keeps them equal.
export const READER_COMPONENTS = [
  "Card", "CardHeader", "TextContent", "MarkDownRenderer", "Callout", "TextCallout", "CodeBlock", "Separator", "InlineHeader",
  "Table", "Col",
  "BarChart", "LineChart", "AreaChart", "RadarChart", "HorizontalBarChart", "Series",
  "PieChart", "RadialChart", "SingleStackedBarChart", "Slice",
  "ScatterChart", "ScatterSeries", "Point",
  "ListBlock", "ListItem", "SectionBlock", "SectionItem", "Tabs", "TabItem", "Accordion", "AccordionItem", "Steps", "StepsItem",
  "TagBlock", "Tag", "EntityList", "Icon",
] as const;

export const readerLibrary = libraryWith(READER_COMPONENTS);

export const readerDisplayLibrary = libraryWith(READER_COMPONENTS, [
  "Image", "ImageBlock", "ImageGallery", "ImageText", "ImageTextLarge", "ContextCardBlock", "ContextCardItem", "VisualCardBlock", "VisualCardItem",
]);
