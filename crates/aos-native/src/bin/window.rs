//! Present a bounded stream of complete IPP RGBA captures in an OS window.
//! The window thread accepts one complete frame at a time.
use minifb::{Key, MouseButton, MouseMode, Window, WindowOptions};
use serde_json::json;
use std::io::{self, Read};
use std::sync::mpsc::{self, TryRecvError};

type Frame = (usize, usize, Vec<u32>);

fn read_frame(input: &mut impl Read) -> io::Result<Frame> {
    let mut header = [0; 8];
    input.read_exact(&mut header)?;
    let width = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
    let height = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
    if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
        return Err(io::Error::other("Invalid display dimensions"));
    }
    let mut bytes = vec![0; width * height * 4];
    input.read_exact(&mut bytes)?;
    let pixels = bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|p| u32::from_be_bytes([0, p[0], p[1], p[2]]))
        .collect();
    Ok((width, height, pixels))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut window = Window::new(
        "AOS",
        960,
        680,
        WindowOptions {
            resize: true,
            ..WindowOptions::default()
        },
    )?;
    window.set_target_fps(60);
    let (send, receive) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Ok(frame) = read_frame(&mut input) {
            if send.send(frame).is_err() {
                break;
            }
        }
    });
    let mut last_size = (0, 0);
    let mut pressed = false;
    let mut image = None;
    while window.is_open() && !window.is_key_down(Key::Escape) {
        let size = window.get_size();
        if size != last_size && size.0 > 0 && size.1 > 0 {
            last_size = size;
            println!(
                "{}",
                json!({"type":"resize","width":size.0,"height":size.1})
            );
        }
        let down = window.get_mouse_down(MouseButton::Left);
        if down
            && !pressed
            && let Some((x, y)) = window.get_mouse_pos(MouseMode::Discard)
        {
            println!("{}", json!({"type":"press","x":x,"y":y}));
        }
        pressed = down;
        if window.is_key_pressed(Key::N, minifb::KeyRepeat::No) {
            println!("{}", json!({"type":"open"}));
        }
        let mut changed = false;
        match receive.try_recv() {
            Ok(frame) => {
                image = Some(frame);
                changed = true;
            }
            Err(TryRecvError::Disconnected) => break,
            Err(TryRecvError::Empty) => (),
        }
        if let Some((width, height, pixels)) = &image {
            window.update_with_buffer(pixels, *width, *height)?;
            if changed {
                println!("{}", json!({"type":"presented"}));
            }
        } else {
            window.update();
        }
    }
    Ok(())
}
