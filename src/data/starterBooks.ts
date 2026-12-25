import type { BookRecord } from '../types/book';
import { buildBookPage } from '../lib/textParser';

export const STARTER_BOOKS: BookRecord[] = [
  {
    id: 'starter-time-machine',
    title: 'The Time Machine',
    author: 'H. G. Wells',
    source: 'starter',
    coverUrl: '/src/assets/images/cover_time_machine_1798205472410.jpg',
    pageCount: 4,
    currentPage: 1,
    currentSentenceIndex: 0,
    lastReadAt: Date.now() - 1000 * 60 * 12,
    addedAt: Date.now() - 1000 * 60 * 60 * 24,
    pages: [
      buildBookPage(
        1,
        [
          { text: 'Chapter I · Introduction', isHeading: true },
          {
            text: 'The Time Traveller (for so it will be convenient to speak of him) was expounding a recondite matter to us. His grey eyes shone and twinkled, and his usually pale face was flushed and animated. The fire burned brightly, and the soft radiance of the incandescent lights in the lilies of silver caught the bubbles that flashed and passed in our glasses.',
          },
          {
            text: 'Our chairs, being his patents, embraced and caressed us rather than submitted to be sat upon, and there was that luxurious after-dinner atmosphere when thought roams gracefully free of the trammels of precision. And he put it to us in this way—marking the points with a lean forefinger—as we sat and lazily admired his earnestness over this new paradox.',
          },
          {
            text: '“You must follow me carefully. I shall have to controvert one or two ideas that are almost universally accepted. The geometry, for instance, they taught you at school is founded on a misconception.”',
          },
        ],
        'Chapter I · Introduction'
      ),
      buildBookPage(
        2,
        [
          { text: 'The Fourth Dimension', isHeading: true },
          {
            text: '“Is not that rather a large thing to expect us to begin upon?” said Filby, an argumentative person with red hair.',
          },
          {
            text: '“I do not mean to ask you to accept anything without reasonable ground for it. You will soon admit as much as I need from you. You know of course that a mathematical line, a line of thickness nil, has no real existence. Neither has a mathematical plane. These things are mere abstractions.”',
          },
          {
            text: '“Nor, having only length, breadth, and thickness, can a cube have a real existence.” “There I object,” said Filby. “Of course a solid body may exist. All real things—”',
          },
          {
            text: '“So most people think. But wait a moment. Can an instantaneous cube exist? Clearly any real body must have extension in four directions: it must have Length, Breadth, Thickness, and Duration. There are really four dimensions, three which we call the three planes of Space, and a fourth, Time.”',
          },
        ],
        'The Fourth Dimension'
      ),
      buildBookPage(
        3,
        [
          { text: 'The Model Machine', isHeading: true },
          {
            text: 'The Time Traveller rose and went to his laboratory, returning presently with a small glittering framework scarcely larger than a very small clock, and very delicately made. There was ivory in it, and some transparent crystalline substance.',
          },
          {
            text: 'He set it on the little octagonal table in front of the fire. On this table were two candles, so that the brass and nickel bars caught the warm flickering gleam and threw crisp little shadows across the green baize.',
          },
          {
            text: '“Look at this little lever,” he said calmly. “Press it down, and this model will travel into the future. Press the other, and it will reverse its course through the years. Once I send it upon its way, no hand in this room will touch it again.”',
          },
          {
            text: 'The Psychologist leaned forward and pressed the lever squarely with his forefinger. We saw the lever turn, and I am absolutely certain there was no trickery. There was a breath of wind, and the lamp flame jumped. One of the candles on the mantel was blown out, and the little machine suddenly swung round, became indistinct, was seen as a ghost for a second perhaps, and was gone!',
          },
        ],
        'The Model Machine'
      ),
      buildBookPage(
        4,
        [
          { text: 'Into the Future', isHeading: true },
          {
            text: 'A quiet astonishment settled over the parlor. For almost a full minute no one spoke; only the low crackle of coal in the grate and the steady ticking of the hall clock broke the stillness.',
          },
          {
            text: 'Then the Time Traveller smiled faintly and drew back the velvet curtain leading toward his workshop. Beyond the threshold stood a far larger frame of polished brass, ebony, and quartz—still unfinished along its western edge, yet unmistakably identical in design to the vanished model.',
          },
          {
            text: '“Before the week is out,” he told us softly, “I mean to sit in that saddle myself. When the stars shift overhead and the centuries begin to race past the windows like rain, I shall see what lies beyond our brief afternoon of history.”',
          },
        ],
        'Into the Future'
      ),
    ],
  },
  {
    id: 'starter-sherlock',
    title: 'A Scandal in Bohemia',
    author: 'Arthur Conan Doyle',
    source: 'starter',
    coverUrl: '/src/assets/images/cover_sherlock_holmes_1798205473037.jpg',
    pageCount: 3,
    currentPage: 1,
    currentSentenceIndex: 0,
    lastReadAt: Date.now() - 1000 * 60 * 60 * 5,
    addedAt: Date.now() - 1000 * 60 * 60 * 48,
    pages: [
      buildBookPage(
        1,
        [
          { text: 'Chapter I · Baker Street', isHeading: true },
          {
            text: 'To Sherlock Holmes she is always the woman. I have seldom heard him mention her under any other name. In his eyes she eclipses and predominates the whole of her sex. It was not that he felt any emotion akin to love for Irene Adler. All emotions, and that one particularly, were abhorrent to his cold, precise but admirably balanced mind.',
          },
          {
            text: 'He was, I take it, the most perfect reasoning and observing machine that the world has seen, but as a lover he would have placed himself in a false position. He never spoke of the softer passions, save with a gibe and a sneer.',
          },
          {
            text: 'I had seen little of Holmes lately. My marriage had drifted us away from each other. My own complete happiness, and the home-centered interests which rise up around the man who first finds himself master of his own establishment, were sufficient to absorb all my attention, while Holmes loathed every form of society with his whole Bohemian soul.',
          },
        ],
        'Chapter I · Baker Street'
      ),
      buildBookPage(
        2,
        [
          { text: 'An Evening Visit', isHeading: true },
          {
            text: 'One night—it was on the twentieth of March, 1888—I was returning from a journey to a patient, when my way led me through Baker Street. As I passed the well-remembered door, I was seized with a keen desire to see Holmes again, and to know how he was employing his extraordinary powers.',
          },
          {
            text: 'His rooms were brilliantly lit, and, even as I looked up, I saw his tall, spare figure pass twice in a dark silhouette against the blind. He was pacing the room swiftly, eagerly, with his head sunk upon his chest and his hands clasped behind him.',
          },
          {
            text: 'I rang the bell and was shown up to the chamber which had formerly been in part my own. His manner was not effusive. It seldom was; but he was glad, I think, to see me. With hardly a word spoken, but with a kindly eye, he waved me to an armchair and threw across his case of cigars.',
          },
        ],
        'An Evening Visit'
      ),
      buildBookPage(
        3,
        [
          { text: 'The Unmarked Letter', isHeading: true },
          {
            text: '“You have not been listening carefully, Watson,” said Holmes, settling back beside the glowing hearth. “Look at the paper I received by the last post. Hold it toward the lamp, and tell me what you observe about its texture.”',
          },
          {
            text: 'I lifted the heavy, cream-colored sheet toward the light. There were no stamps, no return address, and neither signature nor crest upon the folded edge—only a crisp watermark woven deeply into the linen fiber.',
          },
          {
            text: '“It was made in Bohemia,” Holmes murmured, tapping his fingertips softly together as the carriage wheels echoed on the wet cobblestones below. “And if I am not mistaken, the visitor who sent it will be climbing our stairs before the chime strikes eight.”',
          },
        ],
        'The Unmarked Letter'
      ),
    ],
  },
];
